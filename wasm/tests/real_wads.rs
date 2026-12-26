//! End-to-end tests with real WAD copies.
//! Skipped unless the `SKIN_TEST_WADS` folder is set: Riot's files are not kept in the repository.

use std::{collections::BTreeSet, fs::File, io::BufReader, io::Cursor};

use ltk_wad::Wad;

/// Collects text paths and `{"wad": hash}` references as hashes.
fn references(json: &serde_json::Value, out: &mut BTreeSet<u64>) {
    match json {
        serde_json::Value::String(s) if s.contains('/') => drop(out.insert(mortskin::hash_path(s))),
        serde_json::Value::Array(a) => a.iter().for_each(|v| references(v, out)),
        serde_json::Value::Object(o) => {
            if let Some(hash) = o.get("wad").and_then(|v| v.as_str()) {
                out.insert(u64::from_str_radix(hash, 16).unwrap());
            }
            o.values().for_each(|v| references(v, out));
        }
        _ => {}
    }
}

fn header(packet: &[u8]) -> serde_json::Value {
    let size = u32::from_le_bytes(packet[..4].try_into().unwrap()) as usize;
    serde_json::from_slice(&packet[4..4 + size]).unwrap()
}

#[test]
fn every_skin_in_real_wads() {
    let Ok(folder) = std::env::var("SKIN_TEST_WADS") else { return };
    let mut workers = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        workers.push(std::thread::spawn(move || check(&path)));
    }
    assert!(!workers.is_empty());
    let failures: Vec<String> = workers.into_iter().flat_map(|w| w.join().unwrap()).collect();
    assert!(failures.is_empty(), "{} errors:\n{}", failures.len(), failures.join("\n"));
}

fn check(path: &std::path::Path) -> Vec<String> {
    let champion = path.file_name().unwrap().to_str().unwrap().split('.').next().unwrap().to_lowercase();
    let mut wad = Wad::mount(BufReader::new(File::open(path).unwrap())).unwrap();
    let mut failures = Vec::new();
    let mut paths = BTreeSet::new();
    let mut bins = BTreeSet::new();
    let mut skins = 0;
    for number in 0..200 {
        let name = format!("data/characters/{champion}/skins/skin{number}.bin");
        if wad.chunks().get(ltk_wad::WadHash(mortskin::hash_path(&name))).is_some() {
            skins += 1;
            bins.insert(name);
        }
    }
    let mut seen = BTreeSet::new();
    while let Some(name) = bins.pop_first() {
        if !seen.insert(name.clone()) {
            continue;
        }
        let Ok(data) = mortskin::wad_read(&mut wad, mortskin::hash_path(&name)) else { continue };
        match mortskin::bin(&data, &[]) {
            Ok(out) => {
                let json = header(&out);
                references(&json["objects"], &mut paths);
                bins.extend(json["links"].as_array().unwrap().iter().map(|l| l.as_str().unwrap().to_lowercase()));
            }
            Err(e) => failures.push(format!("{name}: {e}")),
        }
    }
    let mut counts = std::collections::BTreeMap::new();
    let mut missing = Vec::new();
    for path in &paths {
        let Ok(data) = mortskin::wad_read(&mut wad, *path) else {
            missing.push(format!("{path:016x}"));
            continue;
        };
        let (kind, result) = match data.get(..4).unwrap_or_default() {
            [0x33, 0x22, 0x11, 0x00] => ("skn", mortskin::mesh(&data)),
            [_, _, _, _] if data.get(4..8) == Some(&[0xC3, 0x4F, 0xFD, 0x22]) => ("skl", mortskin::skeleton(&data)),
            b"r3d2" if matches!(&data[4..8], b"anmd" | b"canm") => ("anm", mortskin::animation(&data)),
            b"TEX\0" | b"DDS " => ("texture", mortskin::texture(&data, 256)),
            _ => continue,
        };
        *counts.entry(kind.to_string()).or_insert(0) += 1;
        if let Err(e) = result {
            failures.push(format!("{kind} {path:016x}: {e}"));
        }
    }
    println!("{champion}: {skins} skins, {counts:?}, outside the WAD {}: {:?}", missing.len(), &missing[..missing.len().min(6)]);
    failures
}

#[test]
fn built_wad_reads_back() {
    let files: [(&str, Vec<u8>); 2] =
        [("assets/a.bin", vec![7; 50_000]), ("data/b.txt", (0..=255).cycle().take(9000).collect())];
    let mut input = Vec::new();
    for (path, data) in &files {
        input.extend(mortskin::hash_path(path).to_le_bytes());
        input.extend((data.len() as u32).to_le_bytes());
        input.extend(data);
    }
    let mut wad = Wad::mount(Cursor::new(mortskin::wad_build(&input).unwrap())).unwrap();
    for (path, data) in &files {
        assert_eq!(&mortskin::wad_read(&mut wad, mortskin::hash_path(path)).unwrap(), data);
    }
    assert!(mortskin::wad_build(&input[..40]).is_err());
}

#[test]
fn encoded_texture_decodes_to_similar_colors() {
    let rgba: Vec<u8> = [200, 40, 90, 255].repeat(64 * 64);
    let tex = mortskin::encode_tex(64, 64, &rgba, &[]).unwrap();
    let out = mortskin::texture(&tex, 0).unwrap();
    let pixels = &out[out.len() - rgba.len()..];
    assert!(pixels.iter().zip(&rgba).all(|(a, b)| a.abs_diff(*b) < 10));
    assert_eq!(header(&out)["width"], 64);
}

#[test]
fn garbage_is_an_error_not_a_crash() {
    for data in [&[][..], &[0; 64][..], b"r3d2canm\0\0\0\0garbage", b"TEX\0\x01", b"PROP\x03\0\0\0"] {
        assert!(mortskin::mesh(data).is_err());
        assert!(mortskin::skeleton(data).is_err());
        assert!(mortskin::animation(data).is_err());
        assert!(mortskin::texture(data, 0).is_err());
        assert!(mortskin::bin(data, &[]).is_err());
    }
}
