//! Package and repair tests with real mods.
//! Skipped unless `SKIN_TEST_MODS` (mods) and `SKIN_TEST_WADS` (current WAD copies) are set.
use std::{collections::BTreeMap, io::Cursor, path::PathBuf};

use ltk_wad::Wad;
use serde_json::{json, Value};
use mortskin::{hash_path, modpkg, repair, texture, wad_read};

fn unpack(packet: &[u8]) -> (Value, &[u8]) {
    let size = u32::from_le_bytes(packet[..4].try_into().unwrap()) as usize;
    (serde_json::from_slice(&packet[4..4 + size]).unwrap(), &packet[(4 + size + 3) & !3..])
}

fn folder(name: &str) -> Vec<PathBuf> {
    let Ok(folder) = std::env::var(name) else { return Vec::new() };
    std::fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().path()).collect()
}

fn package_files(data: &[u8]) -> (Value, BTreeMap<String, Vec<u8>>) {
    let packet = modpkg::open(data).unwrap();
    let (mut header, body) = unpack(&packet);
    let mut files = BTreeMap::new();
    for file in header["files"].as_array().unwrap() {
        let at = file["at"].as_u64().unwrap() as usize;
        let size = file["size"].as_u64().unwrap() as usize;
        files.insert(format!("{}/{}/{}/{}", file["layer"], file["wad"], file["hash"], file["path"]), body[at..at + size].to_vec());
    }
    if let Some(cover) = header["cover"].as_array() {
        let part = |i: usize| cover[i].as_u64().unwrap() as usize;
        files.insert("cover".into(), body[part(0)..part(0) + part(1)].to_vec());
    }
    header["files"] = Value::Null;
    header["cover"] = Value::Null;
    (header, files)
}

/// Mod files: `.modpkg` or an extracted `.wad`.
fn contents(path: &PathBuf) -> Vec<Vec<u8>> {
    let data = std::fs::read(path).unwrap();
    if data.starts_with(b"_modpkg_") {
        return package_files(&data).1.into_values().collect();
    }
    if !data.starts_with(b"RW") {
        return Vec::new();
    }
    let mut wad = Wad::mount(Cursor::new(data)).unwrap();
    let hashes: Vec<u64> = wad.chunks().iter().map(|chunk| chunk.path_hash.0).collect();
    hashes.into_iter().map(|hash| wad_read(&mut wad, hash).unwrap()).collect()
}

#[test]
fn package_survives_rewriting() {
    for path in folder("SKIN_TEST_MODS") {
        let data = std::fs::read(&path).unwrap();
        if !data.starts_with(b"_modpkg_") {
            continue;
        }
        let (info, before) = package_files(&data);
        let same = modpkg::rebuild(&data, r#"{"set":[],"remove":[]}"#, &[]).unwrap();
        assert_eq!((info.clone(), before.clone()), package_files(&same));

        let packet = modpkg::open(&data).unwrap();
        let listed = unpack(&packet).0;
        let (first, second) = (&listed["files"][0], &listed["files"][1]);
        let change = json!({
            "set": [
                {"layer": first["layer"], "wad": first["wad"], "hash": first["hash"], "path": first["path"], "at": 0, "size": 3},
                {"layer": "base", "wad": first["wad"], "hash": format!("{:016x}", hash_path("assets/yeni.tex")), "path": "assets/yeni.tex", "at": 3, "size": 2},
            ],
            "remove": [{"layer": second["layer"], "wad": second["wad"], "hash": second["hash"]}],
        });
        let (_, after) = package_files(&modpkg::rebuild(&data, &change.to_string(), b"abcde").unwrap());
        assert_eq!(after.len(), before.len());
        assert_eq!(after.values().filter(|data| data.as_slice() == b"abc" || data.as_slice() == b"de").count(), 2);
    }
}

#[test]
fn dds_blocks_move_without_loss() {
    std::thread::scope(|scope| {
        for path in folder("SKIN_TEST_MODS") {
            scope.spawn(move || {
                let (mut moved, mut largest) = (0, 0);
                for data in contents(&path).iter().filter(|data| data.starts_with(b"DDS ")) {
                    let info = unpack(&repair::texture_info(data).unwrap()).0;
                    if info["cube"] == true {
                        assert!(repair::dds_to_tex(data).is_err());
                        continue;
                    }
                    let tex = repair::dds_to_tex(data).unwrap();
                    let after = unpack(&repair::texture_info(&tex).unwrap()).0;
                    assert_eq!((&info["width"], &info["height"]), (&after["width"], &after["height"]));
                    assert!(after["error"].is_null() && after["available"] == after["mips"]);
                    if info["lossless"] == true && moved < 60 {
                        let (old, new) = (texture(data, 0).unwrap(), texture(&tex, 0).unwrap());
                        // The blocks are equal; the two decoders may round a few units differently per channel.
                        let (old, new) = (unpack(&old).1, unpack(&new).1);
                        let worst = old.iter().zip(new).map(|(a, b)| a.abs_diff(*b)).max().unwrap();
                        assert!(old.len() == new.len() && worst <= 8, "{worst} {} {} {info}", old.len(), new.len());
                        largest = largest.max(worst);
                        moved += 1;
                    }
                }
                println!("{}: {moved} lossless textures, largest difference {largest}", path.display());
            });
        }
    });
}

#[test]
fn old_bins_become_current() {
    let mut schema = repair::Schema::default();
    for path in folder("SKIN_TEST_WADS") {
        let champion = path.file_name().unwrap().to_str().unwrap().split('.').next().unwrap().to_lowercase();
        let mut wad = Wad::mount(Cursor::new(std::fs::read(&path).unwrap())).unwrap();
        for number in 0..200 {
            let hash = hash_path(&format!("data/characters/{champion}/skins/skin{number}.bin"));
            if let Ok(data) = wad_read(&mut wad, hash) {
                schema.learn(&data).unwrap();
            }
        }
    }
    let mut converted = 0;
    for path in folder("SKIN_TEST_MODS") {
        for data in contents(&path).iter().filter(|data| data.starts_with(b"PROP")) {
            let before = unpack(&repair::inspect(&schema, data).unwrap()).0;
            let same = repair::apply(&schema, data, &[], "{}").unwrap();
            assert_eq!(before, unpack(&repair::inspect(&schema, &same).unwrap()).0);
            let old = before["convert"].as_array().unwrap();
            let map: serde_json::Map<String, Value> = old
                .iter()
                .map(|text| (text.as_str().unwrap().into(), json!(format!("{:016x}", hash_path(text.as_str().unwrap())))))
                .collect();
            let fixed = repair::apply(&schema, data, &[], &json!({"samplers": true, "convert": map}).to_string()).unwrap();
            let after = unpack(&repair::inspect(&schema, &fixed).unwrap()).0;
            assert!(after["convert"].as_array().unwrap().is_empty() && after["samplers"] == 0);
            assert_eq!(before["objects"].as_object().unwrap().len(), after["objects"].as_object().unwrap().len());
            for hash in map.values() {
                assert!(after["hashes"].as_array().unwrap().contains(hash));
            }
            converted += map.len();
        }
    }
    println!("{converted} paths converted");
}
