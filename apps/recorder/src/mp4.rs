//! The few ISO BMFF boxes the recorder reads: a track's timescale and handler
//! from its initialization segment, and the timing, sync flags and sample
//! bytes of CMAF fragments (`moof` + `mdat`).

use anyhow::{Context, Result, bail};

/// One box: its type and its payload's range in the buffer it was read from.
#[derive(Clone, Copy, Debug)]
pub struct Bx {
    pub kind: [u8; 4],
    /// Offset of the box header.
    pub start: usize,
    /// Offset of the payload, past the header.
    pub body: usize,
    /// Offset just past the box.
    pub end: usize,
}

/// The boxes laid one after another in `data[from..to]`.
pub fn boxes(data: &[u8], from: usize, to: usize) -> Result<Vec<Bx>> {
    let mut found = Vec::new();
    let mut at = from;
    while at + 8 <= to {
        let size32 = u32::from_be_bytes(data[at..at + 4].try_into()?) as u64;
        let kind: [u8; 4] = data[at + 4..at + 8].try_into()?;
        let (size, header) = match size32 {
            0 => ((to - at) as u64, 8),
            1 => {
                if at + 16 > to {
                    bail!("truncated large box header");
                }
                (u64::from_be_bytes(data[at + 8..at + 16].try_into()?), 16)
            }
            n => (n, 8),
        };
        let end = at
            .checked_add(usize::try_from(size)?)
            .context("box size overflows")?;
        if size < header as u64 || end > to {
            bail!("box {} overruns its parent", String::from_utf8_lossy(&kind));
        }
        found.push(Bx {
            kind,
            start: at,
            body: at + header,
            end,
        });
        at = end;
    }
    Ok(found)
}

/// The first child of `parent` of type `kind`.
pub fn child(data: &[u8], parent: &Bx, kind: &[u8; 4]) -> Result<Option<Bx>> {
    Ok(boxes(data, parent.body, parent.end)?
        .into_iter()
        .find(|b| &b.kind == kind))
}

fn path(data: &[u8], parent: &Bx, kinds: &[&[u8; 4]]) -> Result<Option<Bx>> {
    let mut current = *parent;
    for kind in kinds {
        match child(data, &current, kind)? {
            Some(next) => current = next,
            None => return Ok(None),
        }
    }
    Ok(Some(current))
}

fn u32_at(data: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_be_bytes(
        data.get(at..at + 4)
            .context("truncated field")?
            .try_into()?,
    ))
}

fn u64_at(data: &[u8], at: usize) -> Result<u64> {
    Ok(u64::from_be_bytes(
        data.get(at..at + 8)
            .context("truncated field")?
            .try_into()?,
    ))
}

/// A track as its initialization segment describes it.
#[derive(Clone, Debug)]
pub struct InitTrack {
    pub timescale: u32,
    pub default_duration: u32,
    pub default_size: u32,
    pub default_flags: u32,
}

/// Reads the first track of an initialization segment (`ftyp` + `moov`).
pub fn init_track(init: &[u8]) -> Result<InitTrack> {
    let top = boxes(init, 0, init.len())?;
    let moov = top
        .iter()
        .find(|b| &b.kind == b"moov")
        .context("no moov in the init segment")?;
    let trak = child(init, moov, b"trak")?.context("no trak")?;
    let tkhd = child(init, &trak, b"tkhd")?.context("no tkhd")?;
    let version = init[tkhd.body];
    let track_id = u32_at(init, tkhd.body + if version == 1 { 20 } else { 12 })?;
    let mdhd = path(init, &trak, &[b"mdia", b"mdhd"])?.context("no mdhd")?;
    let version = init[mdhd.body];
    let timescale = u32_at(init, mdhd.body + if version == 1 { 20 } else { 12 })?;
    // Fragment defaults, which tfhd and trun may leave to the init segment.
    let mut defaults = (0, 0, 0);
    if let Some(mvex) = child(init, moov, b"mvex")? {
        for trex in boxes(init, mvex.body, mvex.end)?
            .iter()
            .filter(|b| &b.kind == b"trex")
        {
            if u32_at(init, trex.body + 4)? == track_id {
                defaults = (
                    u32_at(init, trex.body + 12)?,
                    u32_at(init, trex.body + 16)?,
                    u32_at(init, trex.body + 20)?,
                );
            }
        }
    }
    Ok(InitTrack {
        timescale,
        default_duration: defaults.0,
        default_size: defaults.1,
        default_flags: defaults.2,
    })
}

/// One sample of a fragment: its decode time, length, composition offset, sync flag and bytes.
#[derive(Clone, Debug)]
pub struct Sample {
    pub decode: u64,
    pub duration: u32,
    pub offset: i64,
    pub sync: bool,
    pub start: usize,
    pub size: usize,
}

/// The samples of every `moof` in `data`, which holds one or more `moof` + `mdat` pairs.
pub fn samples(data: &[u8], track: &InitTrack) -> Result<Vec<Sample>> {
    let mut found = Vec::new();
    for moof in boxes(data, 0, data.len())?
        .iter()
        .filter(|b| &b.kind == b"moof")
    {
        for traf in boxes(data, moof.body, moof.end)?
            .iter()
            .filter(|b| &b.kind == b"traf")
        {
            let tfhd = child(data, traf, b"tfhd")?.context("no tfhd")?;
            let flags = u32_at(data, tfhd.body)? & 0x00ff_ffff;
            let mut at = tfhd.body + 8;
            let mut base = moof.start as u64;
            if flags & 0x01 != 0 {
                base = u64_at(data, at)?;
                at += 8;
            }
            if flags & 0x02 != 0 {
                at += 4;
            }
            let mut duration = track.default_duration;
            let mut size = track.default_size;
            let mut sample_flags = track.default_flags;
            if flags & 0x08 != 0 {
                duration = u32_at(data, at)?;
                at += 4;
            }
            if flags & 0x10 != 0 {
                size = u32_at(data, at)?;
                at += 4;
            }
            if flags & 0x20 != 0 {
                sample_flags = u32_at(data, at)?;
            }
            let tfdt = child(data, traf, b"tfdt")?.context("no tfdt")?;
            let mut decode = if data[tfdt.body] == 1 {
                u64_at(data, tfdt.body + 4)?
            } else {
                u64::from(u32_at(data, tfdt.body + 4)?)
            };
            for trun in boxes(data, traf.body, traf.end)?
                .iter()
                .filter(|b| &b.kind == b"trun")
            {
                let version = data[trun.body];
                let flags = u32_at(data, trun.body)? & 0x00ff_ffff;
                let count = u32_at(data, trun.body + 4)? as usize;
                let mut at = trun.body + 8;
                let mut position = base as usize;
                if flags & 0x01 != 0 {
                    let offset = u32_at(data, at)? as i32;
                    position = (base as i64 + i64::from(offset)) as usize;
                    at += 4;
                }
                let mut first_flags = None;
                if flags & 0x04 != 0 {
                    first_flags = Some(u32_at(data, at)?);
                    at += 4;
                }
                for index in 0..count {
                    let mut d = duration;
                    let mut s = size;
                    let mut f = if index == 0 {
                        first_flags.unwrap_or(sample_flags)
                    } else {
                        sample_flags
                    };
                    let mut cto = 0i64;
                    if flags & 0x100 != 0 {
                        d = u32_at(data, at)?;
                        at += 4;
                    }
                    if flags & 0x200 != 0 {
                        s = u32_at(data, at)?;
                        at += 4;
                    }
                    if flags & 0x400 != 0 {
                        f = u32_at(data, at)?;
                        at += 4;
                    }
                    if flags & 0x800 != 0 {
                        let raw = u32_at(data, at)?;
                        cto = if version == 0 {
                            i64::from(raw)
                        } else {
                            i64::from(raw as i32)
                        };
                        at += 4;
                    }
                    let s = s as usize;
                    if position + s > data.len() {
                        bail!("a sample overruns its fragment");
                    }
                    // sample_is_non_sync_sample is bit 16 of the sample flags.
                    found.push(Sample {
                        decode,
                        duration: d,
                        offset: cto,
                        sync: (f >> 16) & 1 == 0,
                        start: position,
                        size: s,
                    });
                    position += s;
                    decode += u64::from(d);
                }
            }
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bx(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    /// A fragment of `count` samples of `size` bytes and `duration` units from `decode`.
    fn fragment(decode: u64, count: u32, duration: u32, size: u32, first_sync: bool) -> Vec<u8> {
        let tfhd = bx(
            b"tfhd",
            &[[0u8, 2, 0, 0].as_slice(), &1u32.to_be_bytes()].concat(),
        );
        let mut tfdt_body = vec![1u8, 0, 0, 0];
        tfdt_body.extend_from_slice(&decode.to_be_bytes());
        let tfdt = bx(b"tfdt", &tfdt_body);
        // data offset, first sample flags, per-sample duration and size.
        let mut trun_body = vec![0u8, 0, 0x03, 0x05];
        trun_body.extend_from_slice(&count.to_be_bytes());
        let offset_at = trun_body.len();
        trun_body.extend_from_slice(&0u32.to_be_bytes());
        let flags: u32 = if first_sync { 0x0200_0000 } else { 0x0101_0000 };
        trun_body.extend_from_slice(&flags.to_be_bytes());
        for _ in 0..count {
            trun_body.extend_from_slice(&duration.to_be_bytes());
            trun_body.extend_from_slice(&size.to_be_bytes());
        }
        let mut trun = bx(b"trun", &trun_body);
        let traf_len = 8 + tfhd.len() + tfdt.len() + trun.len();
        let mfhd = bx(b"mfhd", &[0u8; 8]);
        let moof_len = 8 + mfhd.len() + traf_len;
        let data_offset = (moof_len + 8) as u32;
        trun[8 + offset_at..8 + offset_at + 4].copy_from_slice(&data_offset.to_be_bytes());
        let traf = bx(b"traf", &[tfhd, tfdt, trun].concat());
        let moof = bx(b"moof", &[mfhd, traf].concat());
        let payload: Vec<u8> = (0..count * size).map(|i| i as u8).collect();
        [moof, bx(b"mdat", &payload)].concat()
    }

    #[test]
    fn reads_samples_across_two_fragments() {
        let track = InitTrack {
            timescale: 15360,
            default_duration: 0,
            default_size: 0,
            default_flags: 0x0101_0000,
        };
        let mut data = fragment(5120, 3, 512, 10, true);
        data.extend(fragment(5120 + 1536, 2, 512, 7, false));
        let found = samples(&data, &track).unwrap();
        assert_eq!(found.len(), 5);
        assert_eq!(found[0].decode, 5120);
        assert!(found[0].sync);
        assert!(!found[1].sync);
        assert_eq!(found[3].decode, 6656);
        assert!(!found[3].sync);
        assert_eq!(data[found[1].start], 10);
        assert_eq!(found[4].size, 7);
    }
}
