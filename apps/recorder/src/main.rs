//! Records a Media over QUIC broadcast for a timeline to scrub back through.
//!
//! It subscribes to every CMAF track the broadcast's hang catalog lists and
//! writes, under `--out`:
//!
//! - `manifest.json`: the tracks, their codecs and initialization segments, and
//!   `origin`, the media timestamp in microseconds of the first recorded video
//!   group, which is tick zero;
//! - `media/<track>/init.mp4` and `media/<track>/<group>.m4s`: each group's
//!   frames, which are CMAF fragments, written as one fragment file;
//! - `peaks/<track>/<page>.f32`: min/max pairs of the audio from tick zero;
//! - `index.jsonl`: one JSON entry per line, numbered by `seq`, for every
//!   fragment, every gap in the broadcast, and every retention prune.
//!
//! Each index entry is also published as a group of the track `index.jsonl` of
//! the broadcast `--index`, so a viewer learns of new fragments over the
//! connection it already has, and reads the index file for what came before.
//!
//! Usage: lumen-recorder --connect http://localhost:4443/ --broadcast demo/fixture.hang
//!        --out recordings/fixture [--index demo/fixture.index] [--retain 7200]

mod mp4;
mod peaks;

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use base64::Engine;
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::mp4::InitTrack;
use crate::peaks::Peaks;

/// Samples summarised by one stored min/max pair, and pairs stored in one page.
const SAMPLES_PER_PAIR: u64 = 1024;
const PAGE_PAIRS: u64 = 8192;
/// How old a group may grow before the subscription gives up on it.
const MAX_AGE: Duration = Duration::from_secs(30);

struct Args {
    connect: url::Url,
    broadcast: String,
    index: String,
    out: PathBuf,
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
            "--out" => out = Some(PathBuf::from(value()?)),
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

/// A fragment kept for retention: where it ends, its file and its track.
struct Kept {
    end: i64,
    key: String,
}

struct State {
    dir: PathBuf,
    manifest: Value,
    index: fs::File,
    seq: u64,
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
    publish: moq_net::track::Producer,
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let partial = path.with_extension("partial");
    fs::write(&partial, bytes)?;
    fs::rename(&partial, path)?;
    Ok(())
}

fn micros(units: i128, timescale: u32) -> i64 {
    // Rounds half away from zero, as tick conversions do.
    let scaled = units * 1_000_000;
    let scale = i128::from(timescale);
    ((scaled + scaled.signum() * scale / 2) / scale) as i64
}

impl State {
    /// Opens the recording directory, resuming an index already there.
    fn open(
        dir: &Path,
        broadcast: &str,
        retain: Option<i64>,
        publish: moq_net::track::Producer,
    ) -> Result<Self> {
        fs::create_dir_all(dir)?;
        let manifest_path = dir.join("manifest.json");
        let manifest: Value = match fs::read(&manifest_path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(_) => json!({
                "version": 1,
                "broadcast": broadcast,
                "origin": null,
                "started": SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64,
                "tracks": {},
            }),
        };
        let origin = manifest["origin"].as_i64();
        let mut seq = 0;
        let mut ends = HashMap::new();
        let mut kept = VecDeque::new();
        let index_path = dir.join("index.jsonl");
        if let Ok(file) = fs::File::open(&index_path) {
            for line in std::io::BufReader::new(file).lines() {
                let entry: Value = serde_json::from_str(&line?)?;
                seq = seq.max(entry["seq"].as_u64().unwrap_or(0) + 1);
                if let (Some(track), Some(at), Some(length)) = (
                    entry["track"].as_str(),
                    entry["timestamp"].as_i64(),
                    entry["duration"].as_i64(),
                ) {
                    let end = ends.entry(track.to_string()).or_insert(i64::MIN);
                    *end = (*end).max(at + length);
                    if let Some(key) = entry["key"].as_str() {
                        kept.push_back(Kept {
                            end: at + length,
                            key: key.to_string(),
                        });
                    }
                }
            }
        }
        let index = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&index_path)?;
        let mut groups = HashMap::new();
        if let Ok(file) = fs::File::open(&index_path) {
            for line in std::io::BufReader::new(file).lines() {
                let entry: Value = serde_json::from_str(&line?)?;
                if let (Some(track), Some(group)) =
                    (entry["track"].as_str(), entry["group"].as_u64())
                {
                    let newest = groups.entry(track.to_string()).or_insert(group);
                    *newest = (*newest).max(group);
                }
            }
        }
        Ok(Self {
            dir: dir.to_path_buf(),
            manifest,
            index,
            seq,
            origin,
            ends,
            groups,
            recent: HashMap::new(),
            reported: HashMap::new(),
            kept,
            retain,
            peaks: None,
            publish,
        })
    }

    fn save_manifest(&self) -> Result<()> {
        write_atomic(
            &self.dir.join("manifest.json"),
            &serde_json::to_vec_pretty(&self.manifest)?,
        )
    }

    /// Numbers an entry, appends it to the index and publishes it.
    fn append(&mut self, mut entry: Value) -> Result<()> {
        entry["seq"] = json!(self.seq);
        self.seq += 1;
        let mut line = serde_json::to_vec(&entry)?;
        let payload = line.clone();
        line.push(b'\n');
        self.index.write_all(&line)?;
        self.index.flush()?;
        self.publish
            .write_frame(moq_net::Timestamp::now(), payload)?;
        Ok(())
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
        write_atomic(&self.dir.join(&key), &init)?;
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
        write_atomic(&self.dir.join(&key), &data)?;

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
                write_atomic(
                    &self.dir.join(format!("peaks/{name}/{page:06}.f32")),
                    &bytes,
                )?;
            }
            entry["peaks"] = json!(peaks.complete);
        }
        self.append(entry)?;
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
        self.settle(&track.name, newest - MAX_AGE.as_micros() as i64, frame / 2)?;
        self.prune(timestamp + duration)?;
        Ok(())
    }

    /// Indexes each hole between a track's fragments that ends before `until`, once, and forgets
    /// fragments too old to border a hole still open.
    fn settle(&mut self, track: &str, until: i64, tolerance: i64) -> Result<()> {
        let Some(recent) = self.recent.get(track) else {
            return Ok(());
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
            self.append(json!({ "gap": true, "track": track, "from": from, "to": to }))?;
        }
        if let Some(recent) = self.recent.get_mut(track) {
            // Keep the newest fragment that ends before `until`, which borders the next hole.
            let keep = recent
                .iter()
                .rposition(|&(_, end)| end <= until)
                .unwrap_or(0);
            recent.drain(..keep);
        }
        Ok(())
    }

    /// Indexes every hole left, as when the broadcast ends and nothing more can fill them.
    fn settle_all(&mut self) -> Result<()> {
        let tracks: Vec<String> = self.recent.keys().cloned().collect();
        for track in tracks {
            self.settle(&track, i64::MAX, 20_000)?;
        }
        Ok(())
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
            let _ = fs::remove_file(self.dir.join(&kept.key));
            pruned = true;
        }
        if !pruned {
            return Ok(());
        }
        if let (Some(origin), Some((name, peaks))) = (self.origin, self.peaks.as_mut()) {
            let sample = (i128::from(before - origin) * i128::from(peaks.sample_rate) / 1_000_000)
                .max(0) as u64;
            for page in peaks.prune_before(sample / peaks.samples_per_pair) {
                let _ = fs::remove_file(self.dir.join(format!("peaks/{name}/{page:06}.f32")));
            }
        }
        self.append(json!({ "prune": true, "before": before }))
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

#[tokio::main]
async fn main() -> Result<()> {
    let args = parse_args()?;
    let subscribe = moq_tokio::origin::spawn();
    let publish = moq_tokio::origin::spawn();
    let index_broadcast = publish.create_broadcast(args.index.as_str())?;
    let index_track = index_broadcast.create_track("index.jsonl", None)?;
    index_broadcast.announce(Default::default())?;
    let state = Arc::new(Mutex::new(State::open(
        &args.out,
        &args.broadcast,
        args.retain,
        index_track,
    )?));

    let mut config = moq_tokio::connect::Config::default();
    config.url = Some(args.connect.clone());
    // The relay's and the publisher's own setting: a host without IPv6 cannot open the default,
    // dual-stack address, and needs `0.0.0.0:0` here.
    if let Ok(bind) = std::env::var("MOQ_CONNECT_BIND") {
        config.bind = Some(bind.parse().context("MOQ_CONNECT_BIND is not an address")?);
    }
    let client = config.init(Default::default())?;
    eprintln!("recording {} into {}", args.broadcast, args.out.display());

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
                _ = tokio::signal::ctrl_c() => break 'connect,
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
                _ = tokio::signal::ctrl_c() => break 'connect,
            }
            if let Err(error) = state.lock().await.settle_all() {
                eprintln!("gaps not indexed: {error:#}");
            }
            eprintln!(
                "broadcast {} ended; waiting for it to return",
                args.broadcast
            );
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
    // Holes still open when the recorder stops can no longer be filled by it.
    state.lock().await.settle_all()?;
    index_broadcast.close();
    Ok(())
}
