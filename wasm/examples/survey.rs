//! `cargo run --example survey -- <game WAD copy> <mod WAD or .modpkg>`: compares the contents of a mod with the game.
use ltk_wad::{Wad, WadHash};
use mortskin::{hash_path, modpkg, repair::{inspect, texture_info, Schema}, wad_read};
use std::{collections::{BTreeMap, BTreeSet}, io::Cursor};

fn header(packet: &[u8]) -> serde_json::Value {
    let size = u32::from_le_bytes(packet[..4].try_into().unwrap()) as usize;
    serde_json::from_slice(&packet[4..4 + size]).unwrap()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let champion = std::path::Path::new(&args[1]).file_name().unwrap().to_str().unwrap().split('.').next().unwrap().to_lowercase();
    let mut game = Wad::mount(Cursor::new(std::fs::read(&args[1]).unwrap())).unwrap();
    let mut schema = Schema::default();
    let mut names: BTreeMap<u64, String> = BTreeMap::new();
    let mut todo: Vec<String> = (0..200).map(|n| format!("data/characters/{champion}/skins/skin{n}.bin")).collect();
    let mut seen = BTreeSet::new();
    while let Some(path) = todo.pop() {
        if !seen.insert(path.to_lowercase()) { continue }
        names.insert(hash_path(&path), path.clone());
        let Ok(data) = wad_read(&mut game, hash_path(&path)) else { continue };
        schema.learn(&data).unwrap();
        let info = header(&inspect(&Schema::default(), &data).unwrap());
        for key in ["links", "texts"] {
            for text in info[key].as_array().unwrap() {
                let text = text.as_str().unwrap().to_owned();
                names.insert(hash_path(&text), text.clone());
                if key == "links" { todo.push(text) }
            }
        }
    }
    let data = std::fs::read(&args[2]).unwrap();
    let mut files: Vec<(u64, Vec<u8>)> = Vec::new();
    if data.starts_with(b"_modpkg_") {
        let packet = modpkg::open(&data).unwrap();
        let info = header(&packet);
        println!("{} | katman {} | hata {} | sampiyon {} | dosya {}", info["info"], info["layers"], info["errors"], info["champions"], info["files"].as_array().unwrap().len());
        let size = u32::from_le_bytes(packet[..4].try_into().unwrap()) as usize;
        let body = &packet[(4 + size + 3) & !3..];
        for file in info["files"].as_array().unwrap() {
            let hash = u64::from_str_radix(file["hash"].as_str().unwrap(), 16).unwrap();
            let at = file["at"].as_u64().unwrap() as usize;
            files.push((hash, body[at..at + file["size"].as_u64().unwrap() as usize].to_vec()));
            names.insert(hash, file["path"].as_str().unwrap().to_owned());
        }
    } else {
        let mut wad = Wad::mount(Cursor::new(data)).unwrap();
        let hashes: Vec<u64> = wad.chunks().iter().map(|c| c.path_hash.0).collect();
        for hash in hashes { files.push((hash, wad_read(&mut wad, hash).unwrap())) }
    }
    for (hash, data) in &files {
        let kind = String::from_utf8_lossy(&data[..data.len().min(8)]).replace(|c: char| !c.is_ascii_graphic(), ".");
        let name = names.get(hash).map_or("?", |n| n);
        let mut note = String::new();
        if data.starts_with(b"TEX\0") || data.starts_with(b"DDS ") {
            note = texture_info(data).map_or_else(|e| e, |p| header(&p).to_string());
        } else if data.starts_with(b"PROP") || data.starts_with(b"PTCH") {
            note = match inspect(&schema, data) {
                Err(e) => format!("HATA {e}"),
                Ok(p) => {
                    let i = header(&p);
                    let missing: Vec<&str> = i["links"].as_array().unwrap().iter().filter_map(|l| l.as_str())
                        .filter(|l| { let h = hash_path(l); !files.iter().any(|f| f.0 == h) && game.chunks().get(WadHash(h)).is_none() }).collect();
                    format!("nesne {} convert {} sampler {} adsiz {} other {} link {} kopuk-link {missing:?}", i["objects"].as_object().unwrap().len(),
                        i["convert"].as_array().unwrap().len(), i["samplers"], i["nameless"], i["other"], i["links"].as_array().unwrap().len())
                }
            };
        }
        println!("{hash:016x} {:>8} {kind:8} oyunda={} {name} {note}", data.len(), game.chunks().get(WadHash(*hash)).is_some());
    }
}
