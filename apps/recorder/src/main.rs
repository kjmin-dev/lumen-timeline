//! Records a Media over QUIC broadcast for a timeline to scrub back through.
//!
//! It subscribes to every CMAF track the broadcast's hang catalog lists and
//! writes, under `--out`, a directory or `s3://<bucket>/<prefix>`:
//!
//! - `manifest.json`: the tracks, their codecs and initialization segments,
//!   `origin`, the media timestamp in microseconds of the first recorded video
//!   group, which is tick zero, and `index`, the index's page size and the first
//!   page retention has kept;
//! - `media/<track>/init.mp4` and `media/<track>/<group>.m4s`: each group's
//!   frames, which are CMAF fragments, written as one fragment file;
//! - `peaks/<track>/<page>.f32`: min/max pairs of the audio from tick zero;
//! - `index/<page>.jsonl`: one JSON entry per line, numbered by `seq`, for every
//!   fragment, every gap in the broadcast, and every retention prune, 256 to a
//!   page.
//!
//! Once stored, each index entry is also published as a group of the track
//! `index.jsonl` of the broadcast `--index`, so a viewer learns of new fragments
//! over the connection it already has, and reads the pages for what came before.
//!
//! A bucket's endpoint and credentials come from `AWS_ENDPOINT_URL`,
//! `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.
//!
//! Usage: lumen-recorder --connect http://localhost:4443/ --broadcast demo/fixture.hang
//!        --out recordings/fixture [--index demo/fixture.index] [--retain 7200]

mod mp4;
mod peaks;
mod store;

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use base64::Engine;
use bytes::Bytes;
use serde_json::{Value, json};
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::{Mutex, mpsc, watch};

use crate::mp4::InitTrack;
use crate::peaks::Peaks;
use crate::store::{Op, PAGE_ENTRIES, Store, page_key};

/// Samples summarised by one stored min/max pair, and pairs stored in one page.
const SAMPLES_PER_PAIR: u64 = 1024;
const PAGE_PAIRS: u64 = 8192;
/// How old a group may grow before the subscription gives up on it.
const MAX_AGE: Duration = Duration::from_secs(30);

struct Args {
    connect: url::Url,
    broadcast: String,
    index: String,
    out: String,
    retain: Option<i64>,
}

fn parse_args() -> Result<Args> {
    let mut connect = None;
    let mut broadcast = None;
    let mut index = None;
    let mut out = None;
    let mut retain = None;
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let mut value = || args.next().with_context(|| format!("{flag} needs a value"));
        match flag.as_str() {
            "--connect" => connect = Some(url::Url::parse(&value()?)?),
            "--broadcast" => broadcast = Some(value()?),
            "--index" => index = Some(value()?),
            "--out" => out = Some(value()?),
            "--retain" => retain = Some(value()?.parse::<i64>()? * 1_000_000),
            other => bail!("unknown flag {other}"),
        }
    }
    let broadcast = broadcast.context("--broadcast is required")?;
    let index = index.unwrap_or_else(|| {
        let base = broadcast.strip_suffix(".hang").unwrap_or(&broadcast);
        format!("{base}.index")
    });
    Ok(Args {
        connect: connect.context("--connect is required")?,
        broadcast,
        index,
        out: out.context("--out is required")?,
        retain,
    })
}

/// A track being recorded.
#[derive(Clone)]
struct Recorded {
    name: String,
    kind: &'static str,
    init: InitTrack,
}

/// When what an index entry describes ends, or the earliest time for one that describes no media.
fn ends_at(entry: &Value) -> i64 {
    match (entry["timestamp"].as_i64(), entry["duration"].as_i64()) {
        (Some(at), Some(length)) => at + length,
        _ => entry["to"].as_i64().unwrap_or(i64::MIN),
    }
}

/// A fragment kept for retention: where it ends, its file and its track.
struct Kept {
    end: i64,
    key: String,
}

struct State {
    writer: mpsc::UnboundedSender<Op>,
    manifest: Value,
    seq: u64,
    /// Each index page still stored, with the time the last of what it describes ends.
    pages: VecDeque<(u64, i64)>,
    origin: Option<i64>,
    /// Where each track's recording ends, in microseconds.
    ends: HashMap<String, i64>,
    /// The newest group recorded on each track, which a resubscription continues after.
    groups: HashMap<String, u64>,
    /// Each track's recent fragments, in time order, and the holes between them already indexed.
    recent: HashMap<String, Vec<(i64, i64)>>,
    reported: HashMap<String, std::collections::BTreeSet<i64>>,
    kept: VecDeque<Kept>,
    retain: Option<i64>,
    peaks: Option<(String, Peaks)>,
}

fn micros(units: i128, timescale: u32) -> i64 {
    // Rounds half away from zero, as tick conversions do.
    let scaled = units * 1_000_000;
    let scale = i128::from(timescale);
    ((scaled + scaled.signum() * scale / 2) / scale) as i64
}

impl State {
    /// Opens a recording, resuming one already in the store. Also returns the newest index page,
    /// which the writer continues.
    async fn open(
        store: &Store,
        broadcast: &str,
        retain: Option<i64>,
        writer: mpsc::UnboundedSender<Op>,
    ) -> Result<(Self, Option<(u64, Bytes)>)> {
        let manifest: Value = match store.get("manifest.json").await? {
            Some(bytes) => serde_json::from_slice(&bytes)?,
            None => json!({
                "version": 2,
                "broadcast": broadcast,
                "origin": null,
                "started": SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64,
                "tracks": {},
                "index": { "pageEntries": PAGE_ENTRIES, "first": 0 },
            }),
        };
        if manifest["version"] != 2 || manifest["index"]["pageEntries"] != PAGE_ENTRIES {
            bail!("the recording there is of another version: record to a new --out");
        }
        let mut state = Self {
            writer,
            origin: manifest["origin"].as_i64(),
            manifest,
            seq: 0,
            pages: VecDeque::new(),
            ends: HashMap::new(),
            groups: HashMap::new(),
            recent: HashMap::new(),
            reported: HashMap::new(),
            kept: VecDeque::new(),
            retain,
            peaks: None,
        };
        let mut pages = store.index_pages().await?;
        for (page, bytes) in &pages {
            let mut ends = i64::MIN;
            for line in bytes.split(|&byte| byte == b'\n') {
                if line.is_empty() {
                    continue;
                }
                let entry: Value = serde_json::from_slice(line)?;
                ends = ends.max(state.resume(&entry));
            }
            state.pages.push_back((*page, ends));
        }
        Ok((state, pages.pop()))
    }

    /// Takes in an entry already in the index, and returns when what it describes ends.
    fn resume(&mut self, entry: &Value) -> i64 {
        self.seq = self.seq.max(entry["seq"].as_u64().unwrap_or(0) + 1);
        let ends = ends_at(entry);
        if let (Some(track), Some(key)) = (entry["track"].as_str(), entry["key"].as_str()) {
            let end = self.ends.entry(track.to_string()).or_insert(ends);
            *end = (*end).max(ends);
            if let Some(group) = entry["group"].as_u64() {
                let newest = self.groups.entry(track.to_string()).or_insert(group);
                *newest = (*newest).max(group);
            }
            // What retention had already deleted is not there to delete again.
            self.kept.push_back(Kept {
                end: ends,
                key: key.to_string(),
            });
        } else if let Some(before) = entry["before"].as_i64() {
            self.kept.retain(|kept| kept.end > before);
        }
        ends
    }

    /// Hands the writer its next operation. It ends only after every sender is gone.
    fn send(&self, op: Op) {
        let _ = self.writer.send(op);
    }

    fn put(&self, key: String, bytes: impl Into<Bytes>) {
        self.send(Op::Put(key, bytes.into()));
    }

    fn save_manifest(&self) -> Result<()> {
        self.put(
            "manifest.json".to_string(),
            serde_json::to_vec_pretty(&self.manifest)?,
        );
        Ok(())
    }

    /// Numbers an entry and hands it to the writer, which stores it and then publishes it.
    fn append(&mut self, mut entry: Value) {
        entry["seq"] = json!(self.seq);
        let page = self.seq / PAGE_ENTRIES;
        let ends = ends_at(&entry);
        match self.pages.back_mut() {
            Some((newest, end)) if *newest == page => *end = (*end).max(ends),
            _ => self.pages.push_back((page, ends)),
        }
        self.send(Op::Entry(self.seq, entry));
        self.seq += 1;
    }

    /// Records one track from the catalog: its init segment and manifest entry.
    fn add_track(
        &mut self,
        name: &str,
        kind: &'static str,
        config: &Value,
    ) -> Result<Option<Recorded>> {
        let container = &config["container"];
        if container["kind"] != "cmaf" {
            eprintln!("skipping {name}: its container is not CMAF");
            return Ok(None);
        }
        let init = base64::engine::general_purpose::STANDARD
            .decode(container["init"].as_str().context("no init segment")?)?;
        let parsed = mp4::init_track(&init)?;
        let key = format!("media/{name}/init.mp4");
        self.put(key.clone(), init);
        let mut track = json!({
            "kind": kind,
            "codec": config["codec"],
            "timescale": parsed.timescale,
            "init": key,
        });
        for field in [
            "codedWidth",
            "codedHeight",
            "framerate",
            "sampleRate",
            "numberOfChannels",
            "description",
        ] {
            if !config[field].is_null() {
                track[field] = config[field].clone();
            }
        }
        if kind == "audio" && self.peaks.is_none() {
            let config_hex = config["description"]
                .as_str()
                .context("audio without a description")?;
            let bytes: Vec<u8> = (0..config_hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&config_hex[i..i + 2], 16))
                .collect::<std::result::Result<_, _>>()?;
            let rate = config["sampleRate"]
                .as_u64()
                .context("audio without a sample rate")? as u32;
            let mut peaks = Peaks::new(&bytes, rate, SAMPLES_PER_PAIR, PAGE_PAIRS)?;
            if let Some(origin) = self.origin {
                peaks.set_origin(origin);
            }
            self.manifest["peaks"] = json!({
                "track": name,
                "sampleRate": rate,
                "samplesPerPair": SAMPLES_PER_PAIR,
                "pagePairs": PAGE_PAIRS,
            });
            self.peaks = Some((name.to_string(), peaks));
        }
        self.manifest["tracks"][name] = track;
        self.save_manifest()?;
        Ok(Some(Recorded {
            name: name.to_string(),
            kind,
            init: parsed,
        }))
    }

    /// Writes one group's fragment and indexes it.
    fn add_fragment(&mut self, track: &Recorded, group: u64, data: Vec<u8>) -> Result<()> {
        let found = mp4::samples(&data, &track.init)?;
        let (Some(first), Some(last)) = (found.first(), found.last()) else {
            return Ok(());
        };
        let timescale = track.init.timescale;
        let start = i128::from(first.decode) + i128::from(first.offset);
        let units = i128::from(last.decode + u64::from(last.duration)) - i128::from(first.decode);
        let timestamp = micros(start, timescale);
        let duration = micros(units, timescale);
        let key = format!("media/{}/{group:012}.m4s", track.name);

        if track.kind == "video" && self.origin.is_none() {
            self.origin = Some(timestamp);
            self.manifest["origin"] = json!(timestamp);
            self.save_manifest()?;
            if let Some((_, peaks)) = self.peaks.as_mut() {
                peaks.set_origin(timestamp);
            }
        }
        let frame = micros(i128::from(first.duration.max(1)), timescale);
        let end = self.ends.entry(track.name.clone()).or_insert(i64::MIN);
        *end = (*end).max(timestamp + duration);
        let newest = self.groups.entry(track.name.clone()).or_insert(group);
        *newest = (*newest).max(group);

        let mut entry = json!({
            "track": track.name,
            "kind": track.kind,
            "group": group,
            "decodeTime": first.decode,
            "timescale": timescale,
            "timestamp": timestamp,
            "duration": duration,
            "keyframe": first.sync,
            "key": key,
            "size": data.len(),
        });
        if let Some((name, peaks)) = self.peaks.as_mut()
            && *name == track.name
        {
            peaks.add(&data, &track.init)?;
            for (page, bytes) in peaks.take_dirty() {
                let key = format!("peaks/{name}/{page:06}.f32");
                let _ = self.writer.send(Op::Put(key, bytes.into()));
            }
            entry["peaks"] = json!(peaks.complete);
        }
        self.put(key.clone(), data);
        self.append(entry);
        self.kept.push_back(Kept {
            end: timestamp + duration,
            key,
        });
        // A broadcast that went away and came back leaves a gap, which the index records once no
        // group that could fill it can still arrive.
        let recent = self.recent.entry(track.name.clone()).or_default();
        let at = recent.partition_point(|&(start, _)| start < timestamp);
        recent.insert(at, (timestamp, timestamp + duration));
        let newest = recent
            .iter()
            .map(|&(_, end)| end)
            .max()
            .unwrap_or(timestamp + duration);
        self.settle(&track.name, newest - MAX_AGE.as_micros() as i64, frame / 2);
        self.prune(timestamp + duration)?;
        Ok(())
    }

    /// Indexes each hole between a track's fragments that ends before `until`, once, and forgets
    /// fragments too old to border a hole still open.
    fn settle(&mut self, track: &str, until: i64, tolerance: i64) {
        let Some(recent) = self.recent.get(track) else {
            return;
        };
        let mut holes = Vec::new();
        for pair in recent.windows(2) {
            let (end, next) = (pair[0].1, pair[1].0);
            if next > end + tolerance && next <= until {
                holes.push((end, next));
            }
        }
        let reported = self.reported.entry(track.to_string()).or_default();
        let fresh: Vec<(i64, i64)> = holes
            .into_iter()
            .filter(|(from, _)| reported.insert(*from))
            .collect();
        for (from, to) in fresh {
            self.append(json!({ "gap": true, "track": track, "from": from, "to": to }));
        }
        if let Some(recent) = self.recent.get_mut(track) {
            // Keep the newest fragment that ends before `until`, which borders the next hole.
            let keep = recent
                .iter()
                .rposition(|&(_, end)| end <= until)
                .unwrap_or(0);
            recent.drain(..keep);
        }
    }

    /// Indexes every hole left, as when the broadcast ends and nothing more can fill them.
    fn settle_all(&mut self) {
        let tracks: Vec<String> = self.recent.keys().cloned().collect();
        for track in tracks {
            self.settle(&track, i64::MAX, 20_000);
        }
    }

    /// Deletes fragments that ended more than the retention window before `newest`.
    fn prune(&mut self, newest: i64) -> Result<()> {
        let Some(window) = self.retain else {
            return Ok(());
        };
        let before = newest - window;
        let mut pruned = false;
        while self.kept.front().is_some_and(|kept| kept.end <= before) {
            let Some(kept) = self.kept.pop_front() else {
                break;
            };
            self.send(Op::Delete(kept.key));
            pruned = true;
        }
        if !pruned {
            return Ok(());
        }
        if let (Some(origin), Some((name, peaks))) = (self.origin, self.peaks.as_mut()) {
            let sample = (i128::from(before - origin) * i128::from(peaks.sample_rate) / 1_000_000)
                .max(0) as u64;
            for page in peaks.prune_before(sample / peaks.samples_per_pair) {
                let _ = self
                    .writer
                    .send(Op::Delete(format!("peaks/{name}/{page:06}.f32")));
            }
        }
        self.append(json!({ "prune": true, "before": before }));
        // Index pages that describe nothing still stored go too, and the manifest names the first
        // left. The newest page stays, and the prune just appended is in it.
        let mut dropped = false;
        while self.pages.len() > 1 && self.pages.front().is_some_and(|&(_, end)| end <= before) {
            if let Some((page, _)) = self.pages.pop_front() {
                self.send(Op::Delete(page_key(page)));
                dropped = true;
            }
        }
        if dropped {
            self.manifest["index"]["first"] = json!(self.pages.front().map(|&(page, _)| page));
            self.save_manifest()?;
        }
        Ok(())
    }
}

/// Reads every group of one track until the track ends.
async fn record_track(
    track: moq_net::track::Consumer,
    recorded: Recorded,
    state: Arc<Mutex<State>>,
) -> Result<()> {
    let mut subscription = moq_net::track::Subscription::default();
    subscription.max_age = MAX_AGE;
    // After a reconnection, continue from the group after the newest recorded, which the relay
    // still holds if it was published while the recorder was away from it.
    if let Some(newest) = state.lock().await.groups.get(&recorded.name) {
        subscription.start = Some(moq_net::track::Position::group(newest + 1));
    }
    let mut subscriber = track.subscribe(subscription).await?;
    let mut readers = Vec::new();
    while let Some(mut group) = subscriber.recv_group().await? {
        let sequence = group.sequence;
        let state = state.clone();
        let recorded = recorded.clone();
        readers.push(tokio::spawn(async move {
            let mut data = Vec::new();
            loop {
                match group.read_frame().await {
                    Ok(Some(frame)) => data.extend_from_slice(&frame.payload),
                    Ok(None) => break,
                    Err(error) => {
                        eprintln!("{}: group {sequence} ended early: {error}", recorded.name);
                        break;
                    }
                }
            }
            if data.is_empty() {
                return;
            }
            if let Err(error) = state.lock().await.add_fragment(&recorded, sequence, data) {
                eprintln!(
                    "{}: group {sequence} not recorded: {error:#}",
                    recorded.name
                );
            }
        }));
        readers.retain(|reader| !reader.is_finished());
    }
    for reader in readers {
        let _ = reader.await;
    }
    Ok(())
}

/// Records a broadcast from its catalog until every track has ended.
async fn record(broadcast: moq_net::broadcast::Consumer, state: Arc<Mutex<State>>) -> Result<()> {
    let catalog_track = broadcast.track("catalog.json")?;
    let mut subscriber = catalog_track
        .subscribe(moq_net::track::Subscription::default())
        .await?;
    let mut group = subscriber
        .recv_group()
        .await?
        .context("the catalog ended")?;
    let frame = group.read_frame().await?.context("an empty catalog")?;
    let catalog: Value = serde_json::from_slice(&frame.payload)?;
    let mut tasks = Vec::new();
    for kind in ["video", "audio"] {
        let Some(renditions) = catalog[kind]["renditions"].as_object() else {
            continue;
        };
        for (name, config) in renditions {
            let Some(recorded) = state.lock().await.add_track(name, kind, config)? else {
                continue;
            };
            let track = broadcast.track(name)?;
            tasks.push(tokio::spawn(record_track(track, recorded, state.clone())));
        }
    }
    if tasks.is_empty() {
        bail!("the catalog lists no CMAF track");
    }
    for task in tasks {
        if let Err(error) = task.await? {
            eprintln!("track ended: {error:#}");
        }
    }
    Ok(())
}

/// Turns true at the first SIGINT, or the SIGTERM a container is stopped with, and stays so: a
/// signal that comes while nothing waits for one is not lost.
fn stop_signal() -> Result<watch::Receiver<bool>> {
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    let (sender, receiver) = watch::channel(false);
    tokio::spawn(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
        let _ = sender.send(true);
    });
    Ok(receiver)
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = parse_args()?;
    let mut stop = stop_signal()?;
    let subscribe = moq_tokio::origin::spawn();
    let publish = moq_tokio::origin::spawn();
    let index_broadcast = publish.create_broadcast(args.index.as_str())?;
    let index_track = index_broadcast.create_track("index.jsonl", None)?;
    index_broadcast.announce(Default::default())?;
    let store = Store::open(&args.out)?;
    let (sender, receiver) = mpsc::unbounded_channel();
    let (state, tail) = State::open(&store, &args.broadcast, args.retain, sender).await?;
    let state = Arc::new(Mutex::new(state));
    let mut index_track = index_track;
    let writer = tokio::spawn(store::write(store, tail, receiver, move |entry| {
        if let Err(error) = index_track.write_frame(moq_net::Timestamp::now(), entry) {
            eprintln!("an index entry was not published: {error}");
        }
    }));

    let mut config = moq_tokio::connect::Config::default();
    config.url = Some(args.connect.clone());
    // The relay's and the publisher's own setting: a host without IPv6 cannot open the default,
    // dual-stack address, and needs `0.0.0.0:0` here.
    if let Ok(bind) = std::env::var("MOQ_CONNECT_BIND") {
        config.bind = Some(bind.parse().context("MOQ_CONNECT_BIND is not an address")?);
    }
    let client = config.init(Default::default())?;
    eprintln!("recording {} into {}", args.broadcast, args.out);

    // A connection that gives up reconnecting is replaced: the recorder waits out any outage.
    'connect: loop {
        let connection = client
            .clone()
            .with_publisher(&publish)
            .with_subscriber(subscribe.clone())
            .connect(args.connect.clone());
        let consumer = subscribe.consume();
        loop {
            let broadcast = tokio::select! {
                found = consumer.routed_broadcast(args.broadcast.as_str()) => match found {
                    Ok(broadcast) => broadcast,
                    Err(error) => {
                        eprintln!("broadcast {} not found: {error}", args.broadcast);
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        continue;
                    }
                },
                _ = stop.wait_for(|stopped| *stopped) => break 'connect,
                closed = connection.closed() => {
                    if let Err(error) = closed {
                        eprintln!("connection lost: {error}; connecting again");
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue 'connect;
                }
            };
            eprintln!("broadcast {} is live", args.broadcast);
            tokio::select! {
                result = record(broadcast, state.clone()) => {
                    if let Err(error) = result {
                        eprintln!("recording stopped: {error:#}");
                    }
                }
                _ = stop.wait_for(|stopped| *stopped) => break 'connect,
            }
            state.lock().await.settle_all();
            eprintln!(
                "broadcast {} ended; waiting for it to return",
                args.broadcast
            );
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
    // Holes still open when the recorder stops can no longer be filled by it.
    let writer_done = {
        let mut state = state.lock().await;
        state.settle_all();
        // The writer finishes once this, the last sender, is gone.
        state.writer = mpsc::unbounded_channel().0;
        writer
    };
    if tokio::time::timeout(Duration::from_secs(20), writer_done)
        .await
        .is_err()
    {
        eprintln!("the store did not take the end of the recording in time");
    }
    index_broadcast.close();
    Ok(())
}
