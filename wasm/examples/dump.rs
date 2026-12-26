//! `cargo run --example dump -- <wad copy> <path or 16-digit hash> [output]`
//! Saves the file as it is when an output is given, otherwise prints the .bin contents as JSON.
use std::{fs::File, io::BufReader};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut wad = ltk_wad::Wad::mount(BufReader::new(File::open(&args[1]).unwrap())).unwrap();
    let hash = match u64::from_str_radix(&args[2], 16) {
        Ok(hash) if args[2].len() == 16 => hash,
        _ => mortskin::hash_path(&args[2]),
    };
    let data = mortskin::wad_read(&mut wad, hash).unwrap();
    if let Some(target) = args.get(3) {
        return std::fs::write(target, data).unwrap();
    }
    let out = mortskin::bin(&data, &[]).unwrap();
    let size = u32::from_le_bytes(out[..4].try_into().unwrap()) as usize;
    println!("{}", String::from_utf8_lossy(&out[4..4 + size]));
}
