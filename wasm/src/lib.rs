//! A thin bridge that exposes the `ltk_*` crates to the browser.
//!
//! LeagueToolkit does all the format work; this crate only turns the results into flat buffers
//! that JavaScript can read.
//!
//! Packet layout: `u32 json length | json | padding to 4 | binary data`. Positions in the JSON are
//! relative to the start of the binary data.
//!
//! Errors raised here are `@name`; the page translates them. Library errors are passed on as text.

use std::io::{Cursor, Read, Seek};

use glam::{Vec2, Vec3, Vec4};
use ltk_anim::{Animation, AnimationAsset, RigResource};
use ltk_hash::{elf::elf, Hash as _, WadHash};
use ltk_mesh::{mem::vertex::ElementName, SkinnedMesh};
use ltk_meta::{property::PropertyValueEnum as Value, BinFile};
use ltk_texture::{
    tex::{EncodeFormat, EncodeOptions, Format},
    Tex, Texture,
};
use ltk_wad::{Wad, WadBuilder, WadChunkBuilder};
use serde_json::{json, Map, Value as Json};

#[cfg(target_arch = "wasm32")]
mod ffi;

pub mod effects;
pub mod modpkg;
pub mod repair;
pub mod sounds;

pub type Result<T> = std::result::Result<T, String>;

pub(crate) fn text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

#[derive(Default)]
struct Blob(Vec<u8>);

impl Blob {
    /// Appends the items and returns the `[position, item count]` pair for the JSON.
    fn put<T: Copy, const N: usize>(&mut self, items: &[T], bytes: fn(T) -> [u8; N]) -> Json {
        while self.0.len() % 4 != 0 {
            self.0.push(0);
        }
        let start = self.0.len();
        self.0.extend(items.iter().flat_map(|item| bytes(*item)));
        json!([start, items.len()])
    }
    fn f32(&mut self, items: &[f32]) -> Json {
        self.put(items, f32::to_le_bytes)
    }
    fn u32(&mut self, items: &[u32]) -> Json {
        self.put(items, u32::to_le_bytes)
    }
    fn u16(&mut self, items: &[u16]) -> Json {
        self.put(items, u16::to_le_bytes)
    }
}

pub(crate) fn packet(header: Json, body: &[u8]) -> Vec<u8> {
    let head = header.to_string();
    let mut out = Vec::with_capacity(8 + head.len() + body.len());
    out.extend((head.len() as u32).to_le_bytes());
    out.extend(head.as_bytes());
    while out.len() % 4 != 0 {
        out.push(0);
    }
    out.extend(body);
    out
}

pub fn hash_path(path: &str) -> u64 {
    WadHash::hash_str(path).0
}

/// The files of a WAD, each as `u64 hash | u32 unpacked size | u32 0`.
pub fn wad_index<R: Read + Seek>(wad: &Wad<R>) -> Vec<u8> {
    let mut out = Vec::new();
    for chunk in wad.chunks().iter() {
        out.extend(chunk.path_hash.0.to_le_bytes());
        out.extend((chunk.uncompressed_size as u32).to_le_bytes());
        out.extend(0u32.to_le_bytes());
    }
    out
}

pub fn wad_read<R: Read + Seek>(wad: &mut Wad<R>, hash: u64) -> Result<Vec<u8>> {
    let chunk = *wad.chunks().get(WadHash(hash)).ok_or("@missingFile")?;
    Ok(wad.load_chunk_decompressed(&chunk).map_err(text)?.into_vec())
}

/// Hashes of files that cannot be read or fail their checksum. Older WAD versions use another
/// checksum, so when most files fail it is ignored and only unreadable files are returned.
pub fn wad_damaged<R: Read + Seek>(wad: &mut Wad<R>) -> Vec<u8> {
    let chunks: Vec<_> = wad.chunks().iter().copied().collect();
    let (mut unreadable, mut mismatched) = (Vec::new(), Vec::new());
    for chunk in &chunks {
        match wad.load_chunk_raw(chunk) {
            Ok(raw) if xxhash_rust::xxh3::xxh3_64(&raw) == chunk.checksum => {}
            Ok(_) if wad.load_chunk_decompressed(chunk).is_ok() => mismatched.push(chunk.path_hash.0),
            _ => unreadable.push(chunk.path_hash.0),
        }
    }
    if mismatched.len() * 2 < chunks.len() {
        unreadable.append(&mut mismatched);
    }
    unreadable.iter().flat_map(|hash| hash.to_le_bytes()).collect()
}

/// Input: a sequence of `u64 hash | u32 size | data`.
pub fn wad_build(mut input: &[u8]) -> Result<Vec<u8>> {
    let mut files = std::collections::HashMap::new();
    let mut builder = WadBuilder::default();
    while !input.is_empty() {
        if input.len() < 12 {
            return Err("@missingRecord".into());
        }
        let hash = u64::from_le_bytes(input[..8].try_into().unwrap());
        let size = u32::from_le_bytes(input[8..12].try_into().unwrap()) as usize;
        let data = input.get(12..12 + size).ok_or("@missingData")?;
        input = &input[12 + size..];
        if files.insert(hash, data).is_none() {
            builder = builder.with_chunk(WadChunkBuilder::default().with_hash(hash));
        }
    }
    let mut out = Cursor::new(Vec::new());
    builder
        .build_to_writer(&mut out, |hash, target| {
            target.get_mut().extend_from_slice(files[&hash.0]);
            Ok(())
        })
        .map_err(text)?;
    Ok(out.into_inner())
}

pub fn mesh(data: &[u8]) -> Result<Vec<u8>> {
    let mesh = SkinnedMesh::from_reader(&mut Cursor::new(data)).map_err(text)?;
    let vertices = mesh.vertex_buffer();
    let vec3 = |name| -> Result<Vec<f32>> {
        let items = vertices.accessor::<Vec3>(name).ok_or("@missingVertex")?;
        Ok(items.iter().flat_map(|v| v.to_array()).collect())
    };
    let positions = vec3(ElementName::Position)?;
    let normals = vec3(ElementName::Normal)?;
    let uvs: Vec<f32> = vertices
        .accessor::<Vec2>(ElementName::Texcoord0)
        .ok_or("@missingVertex")?
        .iter()
        .flat_map(|v| v.to_array())
        .collect();
    let bones: Vec<u16> = vertices
        .accessor::<[u8; 4]>(ElementName::BlendIndex)
        .ok_or("@missingVertex")?
        .iter()
        .flat_map(|v| v.map(u16::from))
        .collect();
    let weights: Vec<f32> = vertices
        .accessor::<Vec4>(ElementName::BlendWeight)
        .ok_or("@missingVertex")?
        .iter()
        .flat_map(|v| v.to_array())
        .collect();

    let total = mesh.index_buffer().count() as i64;
    let mut indices: Vec<u32> = Vec::new();
    let mut ranges = Vec::new();
    for range in mesh.ranges() {
        let end = range.start_index as i64 + range.index_count as i64;
        if range.start_index < 0 || range.index_count < 0 || end > total {
            return Err("@badRange".into());
        }
        let start = indices.len();
        indices.extend(mesh.range_indices(range).map(|i| i as u32));
        ranges.push(json!({"name": range.material, "start": start, "count": indices.len() - start}));
    }
    if indices.iter().any(|i| *i as usize >= vertices.count()) {
        return Err("@badIndex".into());
    }

    let mut blob = Blob::default();
    let header = json!({
        "position": blob.f32(&positions), "normal": blob.f32(&normals), "uv": blob.f32(&uvs),
        "bones": blob.u16(&bones), "weights": blob.f32(&weights), "index": blob.u32(&indices),
        "ranges": ranges,
        "direct": mesh.direct_blend_index_block().is_some(),
    });
    Ok(packet(header, &blob.0))
}

pub fn skeleton(data: &[u8]) -> Result<Vec<u8>> {
    let rig = RigResource::from_reader(&mut Cursor::new(data)).map_err(text)?;
    let joints: Vec<Json> = rig
        .joints()
        .iter()
        .map(|joint| {
            json!({
                "name": joint.name(),
                "hash": elf(joint.name().to_lowercase()) as u32,
                "id": joint.id(),
                "parent": joint.parent_id(),
                "t": joint.local_translation().to_array(),
                "r": joint.local_rotation().to_array(),
                "s": joint.local_scale().to_array(),
                "inverse": joint.inverse_bind_transform().to_cols_array(),
            })
        })
        .collect();
    Ok(packet(json!({"joints": joints, "influences": rig.influences()}), &[]))
}

/// Evaluates the animation frame by frame. Ten numbers per joint and frame: position, rotation, scale.
pub fn animation(data: &[u8]) -> Result<Vec<u8>> {
    let asset = AnimationAsset::from_reader(&mut Cursor::new(data)).map_err(text)?;
    let duration = asset.duration();
    if !duration.is_finite() || duration > 600.0 {
        return Err("@badDuration".into());
    }
    let fps = if asset.fps() > 0.0 { asset.fps().min(30.0) } else { 30.0 };
    let frames = (duration * fps).round() as usize + 1;
    let joints = asset.joints().into_owned();
    let mut evaluator = match &asset {
        AnimationAsset::Compressed(inner) => Some(inner.evaluator()),
        AnimationAsset::Uncompressed(_) => None,
    };
    let times: Vec<f32> = (0..frames).map(|f| (f as f32 / fps).min(duration.max(0.0))).collect();
    let mut values = Vec::with_capacity(frames * joints.len() * 10);
    let mut animated = vec![false; joints.len()];
    for time in &times {
        let pose = match &mut evaluator {
            Some(evaluator) => evaluator.evaluate(*time),
            None => asset.evaluate(*time),
        };
        for (index, joint) in joints.iter().enumerate() {
            match pose.get(joint) {
                Some((r, t, s)) => {
                    animated[index] = true;
                    values.extend(t.to_array());
                    values.extend(r.to_array());
                    values.extend(s.to_array());
                }
                None => values.extend([0., 0., 0., 0., 0., 0., 1., 1., 1., 1.]),
            }
        }
    }
    let mut blob = Blob::default();
    let header = json!({
        "duration": duration, "joints": joints, "animated": animated,
        "times": blob.f32(&times), "values": blob.f32(&values),
    });
    Ok(packet(header, &blob.0))
}

/// Decodes a texture to RGBA8. A `max_size` other than 0 selects the first mip level that fits it.
pub fn texture(data: &[u8], max_size: u32) -> Result<Vec<u8>> {
    let texture = Texture::from_reader(&mut Cursor::new(data)).map_err(text)?;
    let format = match &texture {
        Texture::Tex(tex) => format!("{:?}", tex.format),
        Texture::Dds(_) => "DDS".into(),
    };
    let mut level = 0;
    while max_size > 0
        && level + 1 < texture.mip_count()
        && (texture.width().max(texture.height()) >> level) > max_size
    {
        level += 1;
    }
    let image = texture
        .decode_mipmap(level)
        .map_err(text)?
        .into_rgba_image()
        .map_err(text)?;
    let header = json!({
        "width": image.width(), "height": image.height(), "format": format,
        "fullWidth": texture.width(), "fullHeight": texture.height(),
    });
    Ok(packet(header, image.as_raw()))
}

/// Encodes an RGBA8 image as `.tex` and keeps the format of the original texture, if there is one.
pub fn encode_tex(width: u32, height: u32, rgba: &[u8], original: &[u8]) -> Result<Vec<u8>> {
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return Err("@textureSize".into());
    }
    let transparent = rgba.chunks_exact(4).any(|pixel| pixel[3] < 255);
    let bc1 = EncodeFormat::Bc1 { weigh_colour_by_alpha: false };
    let bc3 = EncodeFormat::Bc3 { weigh_colour_by_alpha: false };
    let format = match Texture::from_reader(&mut Cursor::new(original)) {
        Ok(Texture::Tex(tex)) if tex.format == Format::Bc1 && !transparent => bc1,
        Ok(Texture::Tex(tex)) if tex.format == Format::Bgra8 => EncodeFormat::Bgra8,
        _ => bc3,
    };
    let image = image::RgbaImage::from_raw(width, height, rgba.to_vec()).ok_or("@missingData")?;
    let mut options = EncodeOptions::new(format);
    // The game only expects a mip chain when both sizes are powers of two.
    if width.is_power_of_two() && height.is_power_of_two() {
        options = options.with_mipmaps();
    }
    let tex = Tex::encode_rgba_image(&image, options).map_err(text)?;
    let mut out = Cursor::new(Vec::new());
    tex.write(&mut out).map_err(text)?;
    Ok(out.into_inner())
}

fn fields(class: u32, properties: impl Iterator<Item = (u32, Json)>) -> Json {
    let mut map = Map::new();
    map.insert("class".into(), json!(class));
    for (name, value) in properties {
        map.insert(name.to_string(), value);
    }
    Json::Object(map)
}

fn value(input: &Value) -> Json {
    match input {
        Value::Bool(v) => json!(v.value),
        Value::BitBool(v) => json!(v.value),
        Value::U8(v) => json!(v.value),
        Value::I32(v) => json!(v.value),
        Value::U32(v) => json!(v.value),
        Value::F32(v) => json!(v.value),
        Value::String(v) => json!(v.value),
        Value::ObjectLink(v) => json!({"link": v.value.0}),
        Value::WadChunkLink(v) => json!({"wad": format!("{:016x}", v.value.0)}),
        Value::Struct(v) => fields(v.class_hash.0, v.properties.iter().map(|(k, v)| (k.0, value(v)))),
        Value::Embedded(v) => {
            fields(v.0.class_hash.0, v.0.properties.iter().map(|(k, v)| (k.0, value(v))))
        }
        Value::Container(v) => v.items().iter().map(value).collect(),
        Value::UnorderedContainer(v) => v.0.items().iter().map(value).collect(),
        Value::Optional(v) => v.value().map_or(Json::Null, value),
        Value::Hash(v) => json!(v.value.to_string()),
        Value::I8(v) => json!(v.value),
        Value::I16(v) => json!(v.value),
        Value::U16(v) => json!(v.value),
        Value::Color(v) => json!([v.value.r, v.value.g, v.value.b, v.value.a].map(|part| f32::from(part) / 255.0)),
        Value::Vector2(v) => json!(v.value.to_array()),
        Value::Vector3(v) => json!(v.value.to_array()),
        Value::Vector4(v) => json!(v.value.to_array()),
        Value::Map(v) => {
            let entries: Vec<Json> =
                v.entries().iter().map(|(k, v)| json!([value(k), value(v)])).collect();
            json!({ "map": entries })
        }
        _ => Json::Null,
    }
}

/// Returns only objects of the given `classes`, or every object when `classes` is empty.
pub fn bin(data: &[u8], classes: &[u32]) -> Result<Vec<u8>> {
    let file = BinFile::from_reader(&mut Cursor::new(data)).map_err(text)?;
    let mut objects = Map::new();
    for (path, object) in file.objects() {
        if classes.is_empty() || classes.contains(&object.class_hash.0) {
            let body = fields(
                object.class_hash.0,
                object.properties.iter().map(|(k, v)| (k.0, value(v))),
            );
            objects.insert(path.0.to_string(), body);
        }
    }
    let links = file.as_prop().map(|bin| bin.dependencies.clone()).unwrap_or_default();
    Ok(packet(json!({"links": links, "objects": objects}), &[]))
}
