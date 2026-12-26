//! Effect and sound edits on real WAD copies.
//! Skipped unless `SKIN_TEST_WADS` is set. Voice banks are only covered when a language WAD is present.
use std::{io::Cursor, path::PathBuf};

use ltk_wad::Wad;
use serde_json::{json, Value};
use mortskin::{bin, effects, hash_path, sounds, wad_read};

type Files = Vec<Wad<Cursor<Vec<u8>>>>;

fn header(packet: &[u8]) -> Value {
    let size = u32::from_le_bytes(packet[..4].try_into().unwrap()) as usize;
    serde_json::from_slice(&packet[4..4 + size]).unwrap()
}

fn wads() -> Files {
    let Ok(folder) = std::env::var("SKIN_TEST_WADS") else { return Vec::new() };
    let paths = std::fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().path());
    paths.map(|path: PathBuf| Wad::mount(Cursor::new(std::fs::read(path).unwrap())).unwrap()).collect()
}

fn file(wads: &mut Files, hash: u64) -> Option<Vec<u8>> {
    wads.iter_mut().find_map(|wad| wad_read(wad, hash).ok())
}

fn fnv(text: &str) -> u32 {
    text.to_lowercase().bytes().fold(0x811c_9dc5, |hash, byte| (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193))
}

/// Every color below a `ValueColor`, in file order.
fn colors(value: &Value, inside: bool, out: &mut Vec<Vec<f64>>) {
    match value {
        Value::Array(items) if inside && items.len() == 4 && items.iter().all(Value::is_number) => {
            out.push(items.iter().map(|item| item.as_f64().unwrap()).collect());
        }
        Value::Array(items) => items.iter().for_each(|item| colors(item, inside, out)),
        Value::Object(map) => {
            let inside = inside || map.get("class") == Some(&json!(fnv("ValueColor")));
            // Curves next to the colors are plain number lists, and some of them happen to have four entries.
            let curves = ["times", "keyTimes", "keyValues"].map(|name| fnv(name).to_string());
            map.iter().filter(|(name, _)| !curves.contains(name)).for_each(|(_, item)| colors(item, inside, out));
        }
        _ => {}
    }
}

#[test]
fn recolor_real_effects() {
    let mut wads = wads();
    let systems = fnv("VfxSystemDefinitionData");
    let mut changed = 0;
    for number in 0..100 {
        let Some(data) = file(&mut wads, hash_path(&format!("data/characters/talon/skins/skin{number}.bin"))) else { continue };
        let before = header(&bin(&data, &[]).unwrap());
        let objects = before["objects"].as_object().unwrap();
        let Some((id, system)) = objects.iter().find(|(_, object)| object["class"] == json!(systems)) else { continue };
        let edited = effects::apply(&data, &json!({ id: {"hue": 120, "saturation": 0, "brightness": -100} }).to_string()).unwrap();
        let after = header(&bin(&edited, &[]).unwrap());
        for (other, object) in objects {
            assert!(other == id || after["objects"][other] == *object, "another record changed");
        }
        assert_eq!(before["links"], after["links"]);
        let (mut old, mut new) = (Vec::new(), Vec::new());
        colors(system, false, &mut old);
        colors(&after["objects"][id], false, &mut new);
        assert_eq!(old.len(), new.len());
        assert!(new.iter().all(|color| color[..3].iter().all(|part| *part == 0.0)));
        assert!(old.iter().zip(&new).all(|(old, new)| old[3] == new[3]), "alpha must not change");
        changed += new.len();
        // Neutral levels give the same file back.
        let same = effects::apply(&data, &json!({ id: {"hue": 0, "saturation": 0, "brightness": 0} }).to_string()).unwrap();
        assert_eq!(header(&bin(&same, &[]).unwrap()), before);
    }
    println!("{changed} colors changed");
}

#[test]
fn replace_real_sounds() {
    let mut wads = wads();
    if wads.is_empty() {
        return;
    }
    let wem = sounds::pcm_wem(&[1, 0].repeat(4800), 1, 48000).unwrap();
    let folder = "assets/sounds/wwise2016";
    let sfx = format!("{folder}/sfx/characters/talon/skins/base/talon_base_sfx");
    let voice = format!("{folder}/vo/en_us/characters/talon/skins/base/talon_base_vo");
    for (events, banks) in [(&sfx, vec![format!("{sfx}_audio.bnk")]), (&voice, vec![format!("{voice}_audio.bnk"), format!("{voice}_audio.wpk")])] {
        let Some(event_bank) = file(&mut wads, hash_path(&format!("{events}_events.bnk"))) else { continue };
        let list = header(&sounds::events(&event_bank).unwrap());
        let events: Vec<&Value> = list["events"].as_array().unwrap().iter().filter(|event| !event["sources"].as_array().unwrap().is_empty()).collect();
        let (mut decoded, mut total) = (0, 0);
        for path in banks {
            let Some(data) = file(&mut wads, hash_path(&path)) else { continue };
            let media = header(&sounds::media(&data).unwrap());
            let media = media["media"].as_array().unwrap();
            total += media.len();
            println!("{path}: {} events, {} media, first {:?}", events.len(), media.len(), media.first());
            for item in media.iter().step_by(media.len() / 12 + 1) {
                let id = item["id"].as_u64().unwrap() as u32;
                match sounds::audio(&data, id) {
                    Ok(sound) => decoded += usize::from(sound.starts_with(b"OggS") || sound.starts_with(b"RIFF")),
                    Err(error) => println!("  {id}: {error}"),
                }
            }
            let Some(id) = media.iter().map(|item| item["id"].as_u64().unwrap() as u32).find(|id| {
                events.iter().any(|event| event["sources"].as_array().unwrap().iter().any(|source| source["id"] == json!(id)))
            }) else { continue };
            let edited = sounds::replace(&data, id, &wem, false).unwrap();
            let sound = sounds::audio(&edited, id).unwrap();
            assert!(sound.starts_with(b"RIFF") && sound.ends_with(&[1, 0].repeat(4800)));
            let after = header(&sounds::media(&edited).unwrap());
            assert_eq!(after["media"].as_array().unwrap().len(), media.len());
            for item in media.iter().filter(|item| item["id"] != json!(id)) {
                assert!(after["media"].as_array().unwrap().contains(item), "another sound changed");
            }
            let bank = sounds::use_pcm(&event_bank, &json!({ id.to_string(): wem.len() }).to_string()).unwrap();
            assert_eq!(header(&sounds::events(&bank).unwrap()), list);
            assert_ne!(bank, event_bank);
        }
        println!("{decoded} decoded of {total}");
        assert!(total == 0 || decoded > 0);
    }
}
