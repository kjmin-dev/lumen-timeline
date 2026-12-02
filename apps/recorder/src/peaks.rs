//! Waveform peaks of the recorded audio, so a viewer who joins late draws the
//! past without decoding it. AAC is decoded with symphonia, and every
//! `samples_per_pair` samples from tick zero become one min/max pair, as
//! `buildPeakOverview` in `@lumen-timeline/media` lays them out. A pair holds
//! the extremes of its finite samples, with negative zero stored as zero; a
//! pair with no sample holds +inf and -inf, as the media package's kernels do.
//! Pairs are stored in pages of `page_pairs`, rewritten while they fill.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result};
use symphonia::core::codecs::audio::well_known::CODEC_ID_AAC;
use symphonia::core::codecs::audio::{AudioCodecParameters, AudioDecoder, AudioDecoderOptions};
use symphonia::core::packet::Packet;
use symphonia::core::units::{Duration, Timestamp};

use crate::mp4::{InitTrack, samples};

pub struct Peaks {
    decoder: Box<dyn AudioDecoder>,
    pub sample_rate: u32,
    pub samples_per_pair: u64,
    pub page_pairs: u64,
    /// The sample at tick zero, once the first video group fixes it.
    origin: Option<i64>,
    /// Decoded runs that arrived before the origin was known: first sample and samples.
    pending: Vec<(i64, Vec<f32>)>,
    pages: BTreeMap<u64, Vec<f32>>,
    dirty: BTreeSet<u64>,
    /// The decode time the next fragment continues from, to reset the decoder at a gap.
    next_decode: Option<u64>,
    /// Pairs from tick zero whose samples have all been decoded.
    pub complete: u64,
}

impl Peaks {
    /// A decoder for AAC described by its AudioSpecificConfig.
    pub fn new(
        config: &[u8],
        sample_rate: u32,
        samples_per_pair: u64,
        page_pairs: u64,
    ) -> Result<Self> {
        let mut params = AudioCodecParameters::new();
        params
            .for_codec(CODEC_ID_AAC)
            .with_sample_rate(sample_rate)
            .with_extra_data(config.to_vec().into_boxed_slice());
        let mut options = AudioDecoderOptions::default();
        // Every packet yields its frame: priming is part of the broadcast's timeline.
        options.gapless = false;
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(&params, &options)
            .context("no AAC decoder")?;
        Ok(Self {
            decoder,
            sample_rate,
            samples_per_pair,
            page_pairs,
            origin: None,
            pending: Vec::new(),
            pages: BTreeMap::new(),
            dirty: BTreeSet::new(),
            next_decode: None,
            complete: 0,
        })
    }

    /// Fixes tick zero at `micros` and folds in what was decoded before it was known.
    pub fn set_origin(&mut self, micros: i64) {
        if self.origin.is_some() {
            return;
        }
        let origin = (i128::from(micros) * i128::from(self.sample_rate) / 1_000_000) as i64;
        self.origin = Some(origin);
        for (first, run) in std::mem::take(&mut self.pending) {
            self.fold(first, &run);
        }
    }

    /// Decodes one fragment's samples and folds them into the pairs.
    pub fn add(&mut self, data: &[u8], track: &InitTrack) -> Result<()> {
        let found = samples(data, track)?;
        let Some(first) = found.first() else {
            return Ok(());
        };
        if self.next_decode != Some(first.decode) {
            self.decoder.reset();
        }
        let mut interleaved: Vec<f32> = Vec::new();
        for sample in &found {
            let packet = Packet::new(
                0,
                Timestamp::new(sample.decode as i64),
                Duration::new(u64::from(sample.duration)),
                &data[sample.start..sample.start + sample.size],
            );
            let at = (i128::from(sample.decode) * i128::from(self.sample_rate)
                / i128::from(track.timescale)) as i64;
            match self.decoder.decode(&packet) {
                Ok(decoded) => {
                    let count = decoded.spec().channels().count().max(1);
                    interleaved.clear();
                    decoded.copy_to_vec_interleaved(&mut interleaved);
                    let run: Vec<f32> = interleaved.iter().step_by(count).copied().collect();
                    self.push(at, run);
                }
                // A packet that does not decode leaves its pairs empty.
                Err(_) => self.decoder.reset(),
            }
            self.next_decode = Some(sample.decode + u64::from(sample.duration));
        }
        Ok(())
    }

    fn push(&mut self, first: i64, run: Vec<f32>) {
        match self.origin {
            Some(_) => self.fold(first, &run),
            None => self.pending.push((first, run)),
        }
    }

    fn fold(&mut self, first: i64, run: &[f32]) {
        let Some(origin) = self.origin else { return };
        let spp = self.samples_per_pair as i64;
        let page_pairs = self.page_pairs;
        for (i, &value) in run.iter().enumerate() {
            let at = first + i as i64 - origin;
            if at < 0 || !value.is_finite() {
                continue;
            }
            let pair = (at / spp) as u64;
            let page = pair / page_pairs;
            let slot = (pair % page_pairs) as usize;
            let pairs = self.pages.entry(page).or_insert_with(|| {
                let mut empty = Vec::with_capacity(2 * page_pairs as usize);
                for _ in 0..page_pairs {
                    empty.push(f32::INFINITY);
                    empty.push(f32::NEG_INFINITY);
                }
                empty
            });
            let value = value + 0.0;
            if value < pairs[2 * slot] {
                pairs[2 * slot] = value;
            }
            if value > pairs[2 * slot + 1] {
                pairs[2 * slot + 1] = value;
            }
            self.dirty.insert(page);
        }
        let end = first + run.len() as i64 - origin;
        if end > 0 {
            self.complete = self.complete.max((end / spp) as u64);
        }
    }

    /// The pages changed since the last call, as little-endian f32 bytes.
    pub fn take_dirty(&mut self) -> Vec<(u64, Vec<u8>)> {
        let dirty = std::mem::take(&mut self.dirty);
        dirty
            .into_iter()
            .filter_map(|page| {
                let pairs = self.pages.get(&page)?;
                Some((page, pairs.iter().flat_map(|v| v.to_le_bytes()).collect()))
            })
            .collect()
    }

    /// Drops pages that end before `pair`, as retention prunes the audio they summarise.
    pub fn prune_before(&mut self, pair: u64) -> Vec<u64> {
        let last = pair / self.page_pairs;
        let gone: Vec<u64> = self.pages.range(..last).map(|(page, _)| *page).collect();
        for page in &gone {
            self.pages.remove(page);
        }
        gone
    }
}
