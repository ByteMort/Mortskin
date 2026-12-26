//! Reading and writing `.modpkg`. The format itself lives in `ltk_modpkg`.

use std::{collections::HashMap, io::Cursor};

use ltk_modpkg::{
    builder::{ModpkgBuilder, ModpkgChunkBuilder, ModpkgLayerBuilder},
    ChunkKey, LayerHash, Modpkg, ModpkgCompression,
};
use serde_json::{json, Value as Json};

use crate::{hash_path, packet, text, Result};

type Package<'a> = Modpkg<Cursor<&'a [u8]>>;

struct File {
    key: ChunkKey,
    path: String,
    hash: u64,
    layer: String,
    wad: String,
}

fn files(package: &Package) -> Vec<File> {
    let mut files = Vec::new();
    for wad in package.wads().values() {
        for layer in package.layers().values() {
            let (Some(wad_index), Some(layer_index)) =
                (package.wad_index(wad), package.layer_index(&layer.name))
            else {
                continue;
            };
            for key in package.chunks_for_wad_layer(wad_index, layer_index) {
                files.push(File {
                    key: *key,
                    path: package.chunk_paths().get(&package.chunks()[key].path_hash).cloned().unwrap_or_default(),
                    hash: key.path.value(),
                    layer: layer.name.clone(),
                    wad: wad.clone(),
                });
            }
        }
    }
    files.sort_by(|a, b| (&a.wad, &a.layer, a.hash).cmp(&(&b.wad, &b.layer, b.hash)));
    files
}

/// Chunks that belong to no WAD, such as the cover and the readme.
fn meta(package: &mut Package, path: &str) -> Option<Vec<u8>> {
    let hash = ltk_modpkg::ChunkPath::new(path).hash();
    package.load_chunk_decompressed(ChunkKey::new(hash, LayerHash::NONE)).ok().map(Into::into)
}

/// Unreadable chunks do not fail the whole package; they are listed in `errors`.
pub fn open(data: &[u8]) -> Result<Vec<u8>> {
    let mut package = Modpkg::mount_from_reader(Cursor::new(data)).map_err(text)?;
    let metadata = package.load_metadata().map_err(text)?;
    let mut body = Vec::new();
    let mut entries = Vec::new();
    let mut errors = Vec::new();
    for file in files(&package) {
        match package.load_chunk_decompressed(file.key) {
            Ok(content) => {
                // Chunks whose path does not match their hash are only known by the hash.
                let named = hash_path(&file.path) == file.hash;
                entries.push(json!({
                    "path": if named { file.path.as_str() } else { "" },
                    "hash": format!("{:016x}", file.hash),
                    "layer": file.layer, "wad": file.wad, "at": body.len(), "size": content.len(),
                }));
                body.extend_from_slice(&content);
            }
            Err(error) => errors.push(json!({"path": file.path, "error": error.to_string()})),
        }
    }
    let mut cover = Json::Null;
    if let Some(image) = meta(&mut package, "_meta_/thumbnail.webp") {
        cover = json!([body.len(), image.len()]);
        body.extend(image);
    }
    let authors: Vec<&str> = metadata.authors().iter().map(|author| author.name.as_str()).collect();
    let name = if metadata.display_name().is_empty() { metadata.name() } else { metadata.display_name() };
    let header = json!({
        "info": {
            "Name": name, "Author": authors.join(", "), "Version": metadata.version().to_string(),
            "Description": metadata.description().unwrap_or_default(),
        },
        "champions": metadata.champions(), "layers": metadata.layers().iter().map(|layer| json!({
            "Name": layer.name, "DisplayName": layer.display_name, "Priority": layer.priority,
            "StringOverrides": layer.string_overrides,
        })).collect::<Vec<_>>(),
        "files": entries, "cover": cover, "errors": errors,
    });
    Ok(packet(header, &body))
}

/// Rewrites the package with changes. Everything else is kept and the result is verified by reading it.
/// `changes`: `{"set": [{layer, wad, hash, path, at, size}], "remove": [{layer, wad, hash}]}`.
pub fn rebuild(data: &[u8], changes: &str, body: &[u8]) -> Result<Vec<u8>> {
    let changes: Json = serde_json::from_str(changes).map_err(text)?;
    let mut package = Modpkg::mount_from_reader(Cursor::new(data)).map_err(text)?;
    let metadata = package.load_metadata().map_err(text)?;
    if metadata.schema_version > ltk_modpkg::CURRENT_SCHEMA_VERSION {
        return Err("@newerPackage".into());
    }
    if !metadata.hashtables().is_empty() {
        return Err("@hashtables".into());
    }

    let mut contents: HashMap<(String, String, u64), (String, Vec<u8>)> = HashMap::new();
    let list = |name: &str| changes[name].as_array().cloned().unwrap_or_default();
    let key = |item: &Json| -> Result<(String, String, u64)> {
        let part = |name: &str| item[name].as_str().ok_or("@badRequest");
        let hash = u64::from_str_radix(part("hash")?, 16).map_err(text)?;
        Ok((part("layer")?.to_owned(), part("wad")?.to_lowercase(), hash))
    };
    let removed = list("remove").iter().map(key).collect::<Result<std::collections::HashSet<_>>>()?;
    for file in files(&package) {
        let id = (file.layer, file.wad, file.hash);
        if !removed.contains(&id) {
            // `open` reports unreadable files; they are left out of the rewritten package.
            let Ok(content) = package.load_chunk_decompressed(file.key) else { continue };
            // Files without a name that matches their hash are named after the hash.
            let path = if hash_path(&file.path) == id.2 { file.path } else { format!("{:016x}.bin", id.2) };
            contents.insert(id, (path, content.into()));
        }
    }
    for item in list("set") {
        let key = key(&item)?;
        let at = item["at"].as_u64().unwrap_or(0) as usize;
        let size = item["size"].as_u64().unwrap_or(0) as usize;
        let content = body.get(at..at + size).ok_or("@missingData")?.to_vec();
        let path = match (contents.get(&key), item["path"].as_str()) {
            (Some((path, _)), _) => path.clone(),
            (None, Some(path)) if !path.is_empty() => path.to_owned(),
            _ => format!("{:016x}.bin", key.2),
        };
        contents.insert(key, (path, content));
    }

    let mut builder = ModpkgBuilder::default().with_metadata(metadata);
    let mut layers: Vec<_> = package.layers().values().collect();
    layers.sort_by_key(|layer| (layer.priority, layer.name.clone()));
    for layer in layers {
        let layer = ModpkgLayerBuilder::new(&layer.name).map_err(text)?.with_priority(layer.priority);
        builder = builder.with_layer(layer);
    }
    if let Some(image) = meta(&mut package, "_meta_/thumbnail.webp") {
        builder = builder.with_thumbnail(image);
    }
    if let Some(readme) = meta(&mut package, "_meta_/README.md") {
        builder = builder.with_readme(readme);
    }
    if let Ok(license) = package.load_license_text() {
        builder = builder.with_license_text(license);
    }
    for ((layer, wad, hash), (path, _)) in &contents {
        let chunk = ModpkgChunkBuilder::new();
        let chunk = if hash_path(path) == *hash {
            chunk.with_path(path)
        } else {
            chunk.with_hashed_chunk_name(path).map_err(text)?
        };
        let extension = path.rsplit_once('.').map(|(_, extension)| extension);
        builder = builder.with_chunk(
            chunk.with_layer(layer).with_wad(wad).with_compression(ModpkgCompression::for_extension(extension)),
        );
    }
    let mut out = Cursor::new(Vec::new());
    builder
        .build_to_writer(&mut out, |chunk| {
            let key = (chunk.layer().to_owned(), chunk.wad().to_owned(), chunk.path_hash().value());
            Ok(contents[&key].1.clone())
        })
        .map_err(text)?;
    let out = out.into_inner();

    let mut check = Modpkg::mount_from_reader(Cursor::new(out.as_slice())).map_err(text)?;
    let written = files(&check);
    if written.len() != contents.len() {
        return Err("@fileCount".into());
    }
    for file in written {
        let content = check.load_chunk_decompressed(file.key).map_err(text)?;
        if contents.get(&(file.layer, file.wad, file.hash)).map(|(_, data)| &data[..]) != Some(&content[..]) {
            return Err("@verifyPackage".into());
        }
    }
    Ok(out)
}
