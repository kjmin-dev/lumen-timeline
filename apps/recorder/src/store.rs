//! Where a recording is written: a directory, or a bucket of an S3-compatible
//! store such as Cloudflare R2.
//!
//! A bucket cannot append, so the index is kept in pages of `PAGE_ENTRIES`
//! entries, `index/<page>.jsonl`, of which only the newest is written again as
//! it fills. Everything goes through one writer, which takes what has queued up
//! as one batch and, in this order, stores the batch's objects, stores the index
//! pages its entries fall in, publishes the entries, and deletes what retention
//! dropped. An entry a viewer can read therefore names objects that exist, and
//! while the store is slow the pages are written less often instead of later.

use std::collections::BTreeMap;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use bytes::Bytes;
use futures::StreamExt;
use futures::stream::{self, TryStreamExt};
use object_store::aws::AmazonS3Builder;
use object_store::local::LocalFileSystem;
use object_store::path::Path;
use object_store::{DynObjectStore, ObjectStoreExt};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::mpsc;

/// Entries in one page of the index.
pub const PAGE_ENTRIES: u64 = 256;
/// Objects stored at once.
const PARALLEL: usize = 8;

pub fn page_key(page: u64) -> String {
    format!("index/{page:06}.jsonl")
}

/// One recording's objects, under its own prefix.
#[derive(Clone)]
pub struct Store {
    objects: Arc<DynObjectStore>,
    prefix: Path,
}

impl Store {
    pub fn new(objects: Arc<DynObjectStore>, prefix: &str) -> Result<Self> {
        Ok(Self {
            objects,
            prefix: Path::parse(prefix)?,
        })
    }

    /// Opens `--out`: `s3://<bucket>/<prefix>`, whose endpoint and credentials come from the
    /// `AWS_*` environment variables, or a directory.
    pub fn open(out: &str) -> Result<Self> {
        if let Some(rest) = out.strip_prefix("s3://") {
            let (bucket, prefix) = rest.split_once('/').unwrap_or((rest, ""));
            let prefix = prefix.trim_matches('/');
            if bucket.is_empty() || prefix.is_empty() {
                bail!("--out needs a bucket and a prefix: s3://<bucket>/<prefix>");
            }
            let mut builder = AmazonS3Builder::from_env().with_bucket_name(bucket);
            if std::env::var_os("AWS_REGION").is_none()
                && std::env::var_os("AWS_DEFAULT_REGION").is_none()
            {
                // The region R2 answers to.
                builder = builder.with_region("auto");
            }
            return Self::new(Arc::new(builder.build()?), prefix);
        }
        std::fs::create_dir_all(out).with_context(|| format!("creating {out}"))?;
        Self::new(Arc::new(LocalFileSystem::new_with_prefix(out)?), "")
    }

    fn path(&self, key: &str) -> Path {
        key.split('/')
            .fold(self.prefix.clone(), |path, part| path.join(part))
    }

    pub async fn get(&self, key: &str) -> Result<Option<Bytes>> {
        match self.objects.get(&self.path(key)).await {
            Ok(found) => Ok(Some(found.bytes().await?)),
            Err(object_store::Error::NotFound { .. }) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    async fn put(&self, key: &str, bytes: Bytes) -> Result<()> {
        self.objects.put(&self.path(key), bytes.into()).await?;
        Ok(())
    }

    async fn delete(&self, key: &str) -> Result<()> {
        match self.objects.delete(&self.path(key)).await {
            Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    /// The index's pages in order, as a recorder that starts again reads them.
    pub async fn index_pages(&self) -> Result<Vec<(u64, Bytes)>> {
        let dir = self.path("index");
        let mut pages = Vec::new();
        let mut listed = self.objects.list(Some(&dir));
        while let Some(found) = listed.try_next().await? {
            let number = found
                .location
                .filename()
                .and_then(|name| name.strip_suffix(".jsonl"))
                .and_then(|name| name.parse::<u64>().ok());
            if let Some(page) = number {
                pages.push(page);
            }
        }
        pages.sort_unstable();
        let mut read = Vec::with_capacity(pages.len());
        for page in pages {
            let bytes = self.get(&page_key(page)).await?;
            read.push((page, bytes.context("an index page went away")?));
        }
        Ok(read)
    }
}

/// What the recording asks of its writer.
pub enum Op {
    Put(String, Bytes),
    /// An index entry, numbered by `seq`.
    Entry(u64, Value),
    Delete(String),
}

/// Runs the writer until every sender is gone. `tail` is the newest index page as stored, which
/// new entries continue; `publish` is called with each entry once it can be read from the store.
pub async fn write(
    store: Store,
    tail: Option<(u64, Bytes)>,
    mut ops: mpsc::UnboundedReceiver<Op>,
    mut publish: impl FnMut(Vec<u8>),
) {
    let mut pages: BTreeMap<u64, Vec<u8>> = tail
        .into_iter()
        .map(|(page, bytes)| (page, bytes.to_vec()))
        .collect();
    let mut batch = Vec::new();
    while ops.recv_many(&mut batch, 1024).await > 0 {
        // The last write of a key wins, as when a page of peaks is rewritten twice in a batch.
        let mut puts: BTreeMap<String, Bytes> = BTreeMap::new();
        let mut dirty: BTreeMap<String, Bytes> = BTreeMap::new();
        let mut entries = Vec::new();
        let mut deletes = Vec::new();
        for op in batch.drain(..) {
            match op {
                Op::Put(key, bytes) => {
                    puts.insert(key, bytes);
                }
                Op::Entry(seq, entry) => {
                    let line = entry.to_string().into_bytes();
                    let page = pages.entry(seq / PAGE_ENTRIES).or_default();
                    page.extend_from_slice(&line);
                    page.push(b'\n');
                    dirty.insert(page_key(seq / PAGE_ENTRIES), Bytes::new());
                    entries.push(line);
                }
                Op::Delete(key) => deletes.push(key),
            }
        }
        for (page, bytes) in &pages {
            if let Some(slot) = dirty.get_mut(&page_key(*page)) {
                *slot = Bytes::copy_from_slice(bytes);
            }
        }
        // Only the newest page is written again.
        while pages.len() > 1 {
            pages.pop_first();
        }
        put_all(&store, puts).await;
        put_all(&store, dirty).await;
        for entry in entries {
            publish(entry);
        }
        for key in deletes {
            if let Err(error) = store.delete(&key).await {
                eprintln!("{key} not deleted: {error:#}");
            }
        }
    }
}

/// Stores every object, however long the store is away: what is recorded meanwhile stays queued.
async fn put_all(store: &Store, objects: BTreeMap<String, Bytes>) {
    stream::iter(objects)
        .for_each_concurrent(PARALLEL, |(key, bytes)| async move {
            let mut pause = Duration::from_millis(250);
            while let Err(error) = store.put(&key, bytes.clone()).await {
                eprintln!("{key} not stored, trying again: {error:#}");
                tokio::time::sleep(pause).await;
                pause = (pause * 2).min(Duration::from_secs(10));
            }
        })
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use object_store::memory::InMemory;
    use serde_json::json;

    fn store() -> Store {
        Store::new(Arc::new(InMemory::new()), "recordings/show").unwrap()
    }

    fn seqs(page: &Bytes) -> Vec<u64> {
        String::from_utf8_lossy(page)
            .lines()
            .map(|line| {
                let entry: Value = serde_json::from_str(line).unwrap();
                entry["seq"].as_u64().unwrap()
            })
            .collect()
    }

    async fn run(store: &Store, tail: Option<(u64, Bytes)>, ops: Vec<Op>) -> Vec<u64> {
        let (send, receive) = mpsc::unbounded_channel();
        for op in ops {
            let _ = send.send(op);
        }
        drop(send);
        let mut published = Vec::new();
        write(store.clone(), tail, receive, |line| {
            let entry: Value = serde_json::from_slice(&line).unwrap();
            published.push(entry["seq"].as_u64().unwrap());
        })
        .await;
        published
    }

    fn entry(seq: u64) -> Op {
        Op::Entry(seq, json!({ "seq": seq }))
    }

    #[tokio::test]
    async fn entries_fill_pages_and_a_later_writer_continues_the_newest() {
        let store = store();
        let published = run(&store, None, (0..300).map(entry).collect()).await;
        assert_eq!(published, (0..300).collect::<Vec<_>>());
        let pages = store.index_pages().await.unwrap();
        assert_eq!(pages.len(), 2);
        assert_eq!(seqs(&pages[0].1), (0..256).collect::<Vec<_>>());
        assert_eq!(seqs(&pages[1].1), (256..300).collect::<Vec<_>>());

        run(
            &store,
            pages.last().cloned(),
            (300..520).map(entry).collect(),
        )
        .await;
        let pages = store.index_pages().await.unwrap();
        let all: Vec<u64> = pages.iter().flat_map(|(_, page)| seqs(page)).collect();
        assert_eq!(all, (0..520).collect::<Vec<_>>());
        assert_eq!(pages.len(), 3);
    }

    #[tokio::test]
    async fn objects_are_stored_and_deleted_under_the_prefix() {
        let store = store();
        let put = |key: &str, body: &'static str| {
            Op::Put(key.into(), Bytes::from_static(body.as_bytes()))
        };
        run(
            &store,
            None,
            vec![
                put("media/0.m4s/1.m4s", "old"),
                put("media/0.m4s/1.m4s", "new"),
                entry(0),
            ],
        )
        .await;
        let read = store.get("media/0.m4s/1.m4s").await.unwrap();
        assert_eq!(read.as_deref(), Some(&b"new"[..]));
        let absolute = Path::from("recordings/show/media/0.m4s/1.m4s");
        assert!(store.objects.head(&absolute).await.is_ok());
        run(
            &store,
            None,
            vec![
                Op::Delete("media/0.m4s/1.m4s".into()),
                Op::Delete("media/absent".into()),
            ],
        )
        .await;
        assert!(store.get("media/0.m4s/1.m4s").await.unwrap().is_none());
    }
}
