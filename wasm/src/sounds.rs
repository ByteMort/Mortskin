//! Reading and replacing Wwise audio: event banks, media banks (`.bnk`) and packages (`.wpk`).

use std::io::Cursor;

use ltk_wwise::{
    hierarchy::{event_tree, ObjectKind, StreamType, Typed},
    wem::{WemCodec, WemInfo},
    Bank, Package, SourceId,
};
use serde_json::{json, Value as Json};
use ww2ogg::{CodebookLibrary, WwiseRiffVorbis};

use crate::{packet, text, Result};

/// The plugin a bank names for uncompressed audio.
const PCM_PLUGIN: u32 = 0x0001_0001;

/// A file that holds audio. The game keeps it either in a bank or in a package.
enum Media {
    Bank(Box<Bank>),
    Package(Package),
}

impl Media {
    fn read(data: &[u8]) -> Result<Self> {
        let mut reader = Cursor::new(data);
        if data.starts_with(b"r3d2") {
            Package::from_reader(&mut reader).map(Self::Package).map_err(text)
        } else {
            Bank::from_reader(&mut reader).map(|bank| Self::Bank(Box::new(bank))).map_err(text)
        }
    }

    fn get(&self, id: u32) -> Option<&[u8]> {
        match self {
            Self::Bank(bank) => bank.media()?.get(SourceId(id)),
            Self::Package(package) => package.wem(SourceId(id)),
        }
    }

    fn write(&self) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        match self {
            Self::Bank(bank) => bank.to_writer(&mut out),
            Self::Package(package) => package.to_writer(&mut out),
        }
        .map_err(text)?;
        Ok(out)
    }
}

/// The events of a bank and the media each of them can play.
pub fn events(data: &[u8]) -> Result<Vec<u8>> {
    let bank = Bank::from_reader(&mut Cursor::new(data)).map_err(text)?;
    let mut events = Vec::new();
    for object in bank.hierarchy().into_iter().flat_map(|hierarchy| hierarchy.of_kind(ObjectKind::EVENT)) {
        let Some(tree) = event_tree(&[&bank], object.id()).map_err(text)? else { continue };
        let mut sources: Vec<Json> = Vec::new();
        for source in tree.sources() {
            let source = json!({"id": source.source.0, "stream": source.stream_type.0});
            if !sources.contains(&source) {
                sources.push(source);
            }
        }
        events.push(json!({"id": object.id().0, "sources": sources}));
    }
    Ok(packet(json!({"version": bank.header().version.0, "events": events}), &[]))
}

/// The media in a bank or package with what their headers say.
pub fn media(data: &[u8]) -> Result<Vec<u8>> {
    let describe = |id: u32, wem: &[u8]| {
        let info = WemInfo::from_bytes(wem).ok();
        json!({
            "id": id, "size": wem.len(), "codec": info.as_ref().map(|info| info.codec.0),
            "channels": info.as_ref().map(|info| info.channels), "rate": info.as_ref().map(|info| info.sample_rate),
        })
    };
    let list: Vec<Json> = match Media::read(data)? {
        Media::Bank(bank) => bank.media().into_iter().flat_map(|media| media.iter()).map(|(id, wem)| describe(id.0, wem)).collect(),
        Media::Package(package) => package
            .entries()
            .iter()
            .filter_map(|entry| Some(describe(entry.name().strip_suffix(".wem")?.parse().ok()?, entry.data())))
            .collect(),
    };
    Ok(packet(json!({ "media": list }), &[]))
}

fn chunk<'a>(wem: &'a [u8], name: &[u8; 4]) -> Option<&'a [u8]> {
    let mut at = 12;
    while let Some(head) = wem.get(at..at + 8) {
        let size = u32::from_le_bytes(head[4..].try_into().unwrap()) as usize;
        if &head[..4] == name {
            return wem.get(at + 8..(at + 8 + size).min(wem.len()));
        }
        at += 8 + size + (size & 1);
    }
    None
}

/// Extracts one media file in a format browsers play: Vorbis becomes `.ogg`, PCM becomes `.wav`.
pub fn audio(data: &[u8], id: u32) -> Result<Vec<u8>> {
    let media = Media::read(data)?;
    let wem = media.get(id).ok_or("@missingFile")?;
    let info = WemInfo::from_bytes(wem).map_err(text)?;
    match info.codec {
        WemCodec::VORBIS => {
            let convert = |books: CodebookLibrary| -> std::result::Result<Vec<u8>, ww2ogg::WemError> {
                let mut out = Vec::new();
                WwiseRiffVorbis::new(Cursor::new(wem), books)?.generate_ogg(&mut out)?;
                ww2ogg::validate(&out)?;
                Ok(out)
            };
            // Which codebooks were used is not stored in the file; the wrong ones fail validation.
            convert(CodebookLibrary::aotuv_codebooks().map_err(text)?)
                .or_else(|_| convert(CodebookLibrary::default_codebooks()?))
                .map_err(text)
        }
        WemCodec::PCM | WemCodec::PCM_EXTENSIBLE => {
            let samples = chunk(wem, b"data").ok_or("@missingData")?;
            Ok(riff(samples, &wave_format(1, info.channels, info.sample_rate), &[]))
        }
        _ => Err("@codec".into()),
    }
}

/// The 16 bytes that every WAVE format chunk starts with, for 16-bit samples.
fn wave_format(tag: u16, channels: u16, rate: u32) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend(tag.to_le_bytes());
    out.extend(channels.to_le_bytes());
    out.extend(rate.to_le_bytes());
    out.extend((rate * u32::from(channels) * 2).to_le_bytes());
    out.extend((channels * 2).to_le_bytes());
    out.extend(16u16.to_le_bytes());
    out
}

fn riff(samples: &[u8], format: &[u8], junk: &[u8]) -> Vec<u8> {
    let mut out = b"RIFF\0\0\0\0WAVE".to_vec();
    for (name, body) in [(b"fmt ", format), (b"JUNK", junk), (b"data", samples)] {
        if name == b"JUNK" && body.is_empty() {
            continue;
        }
        out.extend(name);
        out.extend((body.len() as u32).to_le_bytes());
        out.extend(body);
    }
    let size = out.len() as u32 - 8;
    out[4..8].copy_from_slice(&size.to_le_bytes());
    out
}

/// Wraps 16-bit samples in the uncompressed form of a Wwise media file.
pub fn pcm_wem(samples: &[u8], channels: u16, rate: u32) -> Result<Vec<u8>> {
    // Wwise channel configuration: count | standard layout << 8 | speaker mask << 12.
    let speakers: u32 = match channels {
        1 => 0x4,
        2 => 0x3,
        _ => return Err("@badRequest".into()),
    };
    if samples.is_empty() || samples.len() % (usize::from(channels) * 2) != 0 || rate == 0 {
        return Err("@badRequest".into());
    }
    let mut format = wave_format(0xFFFE, channels, rate);
    format.extend(6u16.to_le_bytes());
    format.extend(0u16.to_le_bytes());
    format.extend((u32::from(channels) | 1 << 8 | speakers << 12).to_le_bytes());
    let wem = riff(samples, &format, &[0; 4]); // the padding puts the samples on a multiple of 16
    WemInfo::from_bytes(&wem).map_err(text)?;
    Ok(wem)
}

/// Replaces one media file in a bank or package and verifies the result by reading it.
///
/// With `prefix` only as many bytes as before are stored: a bank keeps just the start of media that
/// streams from a package.
pub fn replace(data: &[u8], id: u32, wem: &[u8], prefix: bool) -> Result<Vec<u8>> {
    let mut media = Media::read(data)?;
    let old = media.get(id).ok_or("@missingFile")?.len();
    let wem = if prefix { &wem[..wem.len().min(old)] } else { wem };
    match &mut media {
        Media::Bank(bank) => {
            bank.media_mut().ok_or("@missingFile")?.insert(SourceId(id), wem.to_vec());
        }
        Media::Package(package) => {
            package.insert_wem(SourceId(id), wem.to_vec());
        }
    }
    let out = media.write()?;
    let check = Media::read(&out)?;
    if check.get(id) != Some(wem) {
        return Err("@verifyAudio".into());
    }
    Ok(out)
}

/// Tells an event bank that media are uncompressed now. `sizes`: `{media id: bytes kept in the bank}`.
///
/// The engine picks the decoder from the event bank, not from the media, so replaced media would stay
/// silent without this.
pub fn use_pcm(data: &[u8], sizes: &str) -> Result<Vec<u8>> {
    let sizes: std::collections::HashMap<u32, u32> = serde_json::from_str(sizes).map_err(text)?;
    let mut bank = Bank::from_reader(&mut Cursor::new(data)).map_err(text)?;
    let version = bank.header().version;
    let mut changed = Vec::new();
    for object in bank.hierarchy().ok_or("@missingData")?.of_kind(ObjectKind::SOUND) {
        let Some(Typed::Sound(mut sound)) = object.decode(version).map_err(text)? else { continue };
        let Some(size) = sizes.get(&sound.source.source_id.0) else { continue };
        sound.source.plugin_id = PCM_PLUGIN;
        if sound.source.stream_type != StreamType::STREAMING {
            sound.source.in_memory_size = *size;
        }
        changed.push(Typed::Sound(sound).encode(version).map_err(text)?);
    }
    if changed.is_empty() {
        return Err("@noSound".into());
    }
    let hierarchy = bank.hierarchy_mut().ok_or("@missingData")?;
    for object in changed {
        hierarchy.replace(object);
    }
    let mut out = Vec::new();
    bank.to_writer(&mut out).map_err(text)?;
    if Bank::from_reader(&mut Cursor::new(&out)).map_err(text)?.hierarchy() != bank.hierarchy() {
        return Err("@verifyAudio".into());
    }
    Ok(out)
}
