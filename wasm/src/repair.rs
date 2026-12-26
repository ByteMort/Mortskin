//! `.bin` and texture operations for checking and repairing mods.
//!
//! The current field layout is not hard-coded: it is learned from the `.bin` files of the WAD the
//! user chose (`Schema`), so data is only ever converted to a layout the game really uses.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    io::Cursor,
};

use ltk_hash::{BinHash, Hash as _, WadHash};
use ltk_meta::{
    property::{values, Kind, PropertyValueEnum as Value},
    Bin, BinFile,
};
use ltk_texture::{tex::Format, Texture};
use serde_json::{json, Value as Json};

use crate::{packet, text, Result};

/// The kind of a value and, for collections, the kind of its items.
type Shape = (Kind, Option<Kind>);

/// (class, field) -> current kind. `None` when the game data disagrees; such a field is left alone.
#[derive(Default)]
pub struct Schema(HashMap<(u32, u32), Option<Shape>>);

fn shape(value: &Value) -> Shape {
    let item = match value {
        Value::Container(list) => Some(list.item_kind()),
        Value::UnorderedContainer(list) => Some(list.0.item_kind()),
        Value::Optional(option) => Some(option.item_kind()),
        Value::Map(map) => Some(map.value_kind()),
        _ => None,
    };
    (value.kind(), item)
}

fn children<'a>(value: &'a Value, visit: &mut dyn FnMut(&'a Value)) {
    match value {
        Value::Container(list) => list.items().iter().for_each(visit),
        Value::UnorderedContainer(list) => list.0.items().iter().for_each(visit),
        Value::Optional(option) => option.value().into_iter().for_each(visit),
        Value::Map(map) => map.entries().iter().for_each(|(_, value)| visit(value)),
        _ => {}
    }
}

fn walk<'a>(value: &'a Value, on_field: &mut dyn FnMut(u32, u32, &'a Value), on_value: &mut dyn FnMut(&'a Value)) {
    on_value(value);
    let inner = match value {
        Value::Struct(inner) => Some(inner),
        Value::Embedded(inner) => Some(&inner.0),
        _ => None,
    };
    if let Some(inner) = inner {
        for (name, value) in &inner.properties {
            on_field(inner.class_hash.0, name.0, value);
            walk(value, on_field, on_value);
        }
    }
    children(value, &mut |value| walk(value, on_field, on_value));
}

fn walk_bin<'a>(file: &'a BinFile, on_field: &mut dyn FnMut(u32, u32, &'a Value), on_value: &mut dyn FnMut(&'a Value)) {
    for object in file.objects().values() {
        for (name, value) in &object.properties {
            on_field(object.class_hash.0, name.0, value);
            walk(value, on_field, on_value);
        }
    }
}

pub(crate) fn parse(data: &[u8]) -> Result<BinFile> {
    BinFile::from_reader(&mut Cursor::new(data)).map_err(text)
}

impl Schema {
    pub fn learn(&mut self, data: &[u8]) -> Result<()> {
        let file = parse(data)?;
        walk_bin(
            &file,
            &mut |class, field, value| {
                let found = shape(value);
                self.0
                    .entry((class, field))
                    .and_modify(|known| {
                        if *known != Some(found) {
                            *known = None;
                        }
                    })
                    .or_insert(Some(found));
            },
            &mut |_| {},
        );
        Ok(())
    }

    fn wants(&self, class: u32, field: u32) -> Option<Shape> {
        self.0.get(&(class, field)).copied().flatten()
    }

    /// Whether the field used to be a text path and is a file hash now.
    fn path_became_hash(&self, class: u32, field: u32, value: &Value) -> bool {
        match (shape(value), self.wants(class, field)) {
            ((Kind::String, None), Some((Kind::WadChunkLink, None))) => true,
            ((have, Some(Kind::String)), Some((want, Some(Kind::WadChunkLink)))) => have == want,
            _ => false,
        }
    }
}

struct Sampler {
    class: BinHash,
    name: BinHash,
    texture_name: BinHash,
    texture_path: BinHash,
}

fn sampler() -> Sampler {
    let hash = |name: &str| BinHash::hash_str(name);
    Sampler {
        class: hash("StaticMaterialShaderSamplerDef"),
        name: hash("samplerName"),
        texture_name: hash("textureName"),
        texture_path: hash("texturePath"),
    }
}

/// The old layout has `samplerName` (name) and `textureName` (path); the new one has `textureName` (name) and `texturePath` (path).
fn sampler_state(schema: &Schema, names: &Sampler, inner: &values::Struct) -> Option<bool> {
    let updated = schema.0.contains_key(&(names.class.0, names.texture_path.0));
    if inner.class_hash != names.class || !updated || inner.properties.contains_key(&names.texture_path) {
        return None;
    }
    let path = matches!(inner.properties.get(&names.texture_name), Some(Value::String(v)) if v.value.contains('/'));
    path.then(|| inner.properties.contains_key(&names.name))
}

/// Lists the references of a `.bin` and where it differs from the current layout. Changes nothing.
pub fn inspect(schema: &Schema, data: &[u8]) -> Result<Vec<u8>> {
    let file = parse(data)?;
    let names = sampler();
    let mut convert = BTreeSet::new();
    let mut sampler_paths = BTreeSet::new();
    let mut texts = BTreeSet::new();
    let mut hashes = BTreeSet::new();
    let mut links = BTreeSet::new();
    let mut other: BTreeMap<(u32, u32, String, String), u32> = BTreeMap::new();
    let (mut samplers, mut nameless) = (0, 0);
    walk_bin(
        &file,
        &mut |class, field, value| {
            if schema.path_became_hash(class, field, value) {
                if let Value::String(path) = value {
                    convert.insert(path.value.clone());
                }
                children(value, &mut |item| {
                    if let Value::String(path) = item {
                        convert.insert(path.value.clone());
                    }
                });
            } else if let Some(want) = schema.wants(class, field) {
                let have = shape(value);
                if have != want && !(BinHash(class) == names.class && field == names.texture_name.0) {
                    *other.entry((class, field, format!("{have:?}"), format!("{want:?}"))).or_default() += 1;
                }
            }
        },
        &mut |value| match value {
            Value::String(v) if v.value.contains('/') => drop(texts.insert(v.value.clone())),
            Value::WadChunkLink(v) if v.value.0 != 0 => drop(hashes.insert(format!("{:016x}", v.value.0))),
            Value::ObjectLink(v) if v.value.0 != 0 => drop(links.insert(v.value.0)),
            Value::Struct(values::Struct { .. }) | Value::Embedded(_) => {
                let inner = match value {
                    Value::Struct(inner) => inner,
                    Value::Embedded(inner) => &inner.0,
                    _ => unreachable!(),
                };
                match sampler_state(schema, &names, inner) {
                    Some(true) => {
                        samplers += 1;
                        if let Some(Value::String(path)) = inner.properties.get(&names.texture_name) {
                            if matches!(schema.wants(names.class.0, names.texture_path.0), Some((Kind::WadChunkLink, None))) {
                                sampler_paths.insert(path.value.clone());
                            }
                        }
                    }
                    Some(false) => nameless += 1,
                    None => {}
                }
            }
            _ => {}
        },
    );
    convert.append(&mut sampler_paths);
    let objects: BTreeMap<String, Json> = file
        .objects()
        .iter()
        .map(|(path, object)| {
            let fields: Vec<u32> = object.properties.keys().map(|name| name.0).collect();
            (path.0.to_string(), json!({"class": object.class_hash.0, "fields": fields}))
        })
        .collect();
    let other: Vec<Json> = other
        .into_iter()
        .map(|((class, field, have, want), count)| json!({"class": class, "field": field, "have": have, "want": want, "count": count}))
        .collect();
    let header = json!({
        "override": file.is_override(),
        "links": file.as_prop().map(|bin| bin.dependencies.clone()).unwrap_or_default(),
        "objects": objects, "objectLinks": links, "convert": convert, "texts": texts, "hashes": hashes,
        "samplers": samplers, "nameless": nameless, "other": other,
    });
    Ok(packet(header, &[]))
}

struct Edit<'a> {
    schema: &'a Schema,
    names: Sampler,
    samplers: bool,
    convert: HashMap<String, WadHash>,
    rename: HashMap<String, String>,
    rehash: HashMap<u64, u64>,
}

impl Edit<'_> {
    fn target(&self, value: &Value) -> Option<Value> {
        match value {
            Value::String(path) => {
                self.convert.get(&path.value).map(|hash| Value::WadChunkLink(values::WadChunkLink::new(*hash)))
            }
            _ => None,
        }
    }

    /// A list is either converted as a whole or left as it is.
    fn convert_value(&self, value: &Value) -> Result<Option<Value>> {
        let list = |items: &[Value]| -> Option<Vec<Value>> { items.iter().map(|item| self.target(item)).collect() };
        let container = |items: &[Value]| -> Result<Option<values::Container>> {
            list(items).map(|items| values::Container::new(Kind::WadChunkLink, items)).transpose().map_err(text)
        };
        Ok(match value {
            Value::String(_) => self.target(value),
            Value::Container(old) => container(old.items())?.map(Value::Container),
            Value::UnorderedContainer(old) => {
                container(old.0.items())?.map(|new| Value::UnorderedContainer(values::UnorderedContainer(new)))
            }
            Value::Optional(old) => match old.value() {
                None => Some(values::Optional::empty(Kind::WadChunkLink).map_err(text)?.into()),
                Some(item) => self
                    .target(item)
                    .map(|item| values::Optional::new(Kind::WadChunkLink, Some(item)))
                    .transpose()
                    .map_err(text)?
                    .map(Value::Optional),
            },
            Value::Map(old) => {
                let entries: Option<Vec<_>> =
                    old.entries().iter().map(|(key, item)| Some((key.clone(), self.target(item)?))).collect();
                entries
                    .map(|entries| values::Map::new(old.key_kind(), Kind::WadChunkLink, entries))
                    .transpose()
                    .map_err(text)?
                    .map(Value::Map)
            }
            _ => None,
        })
    }

    fn field(&self, class: u32, field: u32, value: &mut Value) -> Result<()> {
        if self.schema.path_became_hash(class, field, value) {
            if let Some(new) = self.convert_value(value)? {
                *value = new;
                return Ok(());
            }
        }
        self.value(value)
    }

    fn structure(&self, inner: &mut values::Struct) -> Result<()> {
        if self.samplers && sampler_state(self.schema, &self.names, inner) == Some(true) {
            let properties = std::mem::take(&mut inner.properties);
            for (name, value) in properties {
                let name = match name {
                    name if name == self.names.name => self.names.texture_name,
                    name if name == self.names.texture_name => self.names.texture_path,
                    name => name,
                };
                inner.properties.insert(name, value);
            }
        }
        let class = inner.class_hash.0;
        for (name, value) in &mut inner.properties {
            self.field(class, name.0, value)?;
        }
        Ok(())
    }

    fn value(&self, value: &mut Value) -> Result<()> {
        let rebuild = |items: &[Value], kind: Kind| -> Result<values::Container> {
            let mut items = items.to_vec();
            items.iter_mut().try_for_each(|item| self.value(item))?;
            values::Container::new(kind, items).map_err(text)
        };
        match value {
            Value::String(old) => {
                if let Some(new) = self.rename.get(&old.value) {
                    old.value = new.clone();
                }
            }
            Value::WadChunkLink(old) => {
                if let Some(new) = self.rehash.get(&old.value.0) {
                    old.value = WadHash(*new);
                }
            }
            Value::Struct(inner) => self.structure(inner)?,
            Value::Embedded(inner) => self.structure(&mut inner.0)?,
            Value::Container(old) => *old = rebuild(old.items(), old.item_kind())?,
            Value::UnorderedContainer(old) => old.0 = rebuild(old.0.items(), old.0.item_kind())?,
            Value::Optional(old) => {
                if let Some(mut item) = old.value().cloned() {
                    self.value(&mut item)?;
                    *old = values::Optional::new(old.item_kind(), Some(item)).map_err(text)?;
                }
            }
            Value::Map(old) => {
                let mut entries = old.entries().to_vec();
                entries.iter_mut().try_for_each(|(_, item)| self.value(item))?;
                *old = values::Map::new(old.key_kind(), old.value_kind(), entries).map_err(text)?;
            }
            _ => {}
        }
        Ok(())
    }
}

/// Applies the approved changes. `game`: the current version of the same `.bin` in the game, may be empty.
///
/// `edits`: `{samplers, convert: {text: hash}, rename: {text: text}, rehash: {hash: hash},
/// links: [..] | null, objects: [hash], fields: [[object, field]]}`
pub fn apply(schema: &Schema, data: &[u8], game: &[u8], edits: &str) -> Result<Vec<u8>> {
    let edits: Json = serde_json::from_str(edits).map_err(text)?;
    let mut file = parse(data)?;
    let pairs = |name: &str| -> Vec<(String, String)> {
        let map = edits[name].as_object().cloned().unwrap_or_default();
        map.into_iter().filter_map(|(key, value)| Some((key, value.as_str()?.to_owned()))).collect()
    };
    let hex = |value: &str| u64::from_str_radix(value, 16).map_err(text);
    let edit = Edit {
        schema,
        names: sampler(),
        samplers: edits["samplers"] == true,
        convert: pairs("convert").into_iter().map(|(k, v)| Ok((k, WadHash(hex(&v)?)))).collect::<Result<_>>()?,
        rename: pairs("rename").into_iter().collect(),
        rehash: pairs("rehash").into_iter().map(|(k, v)| Ok((hex(&k)?, hex(&v)?))).collect::<Result<_>>()?,
    };
    for object in file.objects_mut().values_mut() {
        let class = object.class_hash.0;
        for (name, value) in &mut object.properties {
            edit.field(class, name.0, value)?;
        }
    }

    let game: Option<Bin> = if game.is_empty() { None } else { parse(game)?.into_prop() };
    let number = |value: &Json| value.as_u64().map(|value| BinHash(value as u32)).ok_or("@badRequest");
    for path in edits["objects"].as_array().into_iter().flatten() {
        let path = number(path)?;
        let object = game.as_ref().and_then(|game| game.objects.get(&path)).ok_or("@noGameObject")?;
        file.objects_mut().entry(path).or_insert_with(|| object.clone());
    }
    for pair in edits["fields"].as_array().into_iter().flatten() {
        let (path, name) = (number(&pair[0])?, number(&pair[1])?);
        let value = game
            .as_ref()
            .and_then(|game| game.objects.get(&path)?.properties.get(&name))
            .ok_or("@noGameObject")?;
        let object = file.objects_mut().get_mut(&path).ok_or("@noModObject")?;
        object.properties.entry(name).or_insert_with(|| value.clone());
    }
    if let (Some(links), Some(bin)) = (edits["links"].as_array(), file.as_prop_mut()) {
        bin.dependencies = links.iter().filter_map(|link| link.as_str().map(str::to_owned)).collect();
    }

    write_verified(&file)
}

/// Writes a `.bin` and checks that reading and writing the result again gives the same bytes.
pub(crate) fn write_verified(file: &BinFile) -> Result<Vec<u8>> {
    let write = |file: &BinFile| -> Result<Vec<u8>> {
        let mut out = Cursor::new(Vec::new());
        file.to_writer(&mut out).map_err(text)?;
        Ok(out.into_inner())
    };
    let out = write(file)?;
    if write(&parse(&out)?)? != out {
        return Err("@verifyBin".into());
    }
    Ok(out)
}

/// Reports the header of a texture and whether its data is complete.
pub fn texture_info(data: &[u8]) -> Result<Vec<u8>> {
    let texture = Texture::from_reader(&mut Cursor::new(data)).map_err(text)?;
    let (kind, format, mips, available) = match &texture {
        Texture::Tex(tex) => ("tex", format!("{:?}", tex.format), tex.mip_count, tex.available_mip_count()),
        Texture::Dds(dds) => ("dds", "DDS".into(), dds.mip_count(), dds.mip_count()),
    };
    let block = !matches!(&texture, Texture::Tex(tex) if !matches!(tex.format, Format::Bc1 | Format::Bc3 | Format::Bc7));
    let error = texture.decode_mipmap(0).map_err(text).err();
    let header = json!({
        "kind": kind, "format": format, "width": texture.width(), "height": texture.height(),
        "mips": mips, "available": available, "lossless": move_blocks(data).is_some(), "block": block, "cube": is_cube(data), "error": error,
    });
    Ok(packet(header, &[]))
}

/// `.dds` -> `.tex`. BC1/BC3 blocks with a full mip chain are moved as they are (lossless); other
/// formats are decoded and encoded again.
pub fn dds_to_tex(data: &[u8]) -> Result<Vec<u8>> {
    if let Some(tex) = move_blocks(data) {
        return Ok(tex);
    }
    if is_cube(data) {
        return Err("@cube".into());
    }
    let image = Texture::from_reader(&mut Cursor::new(data))
        .map_err(text)?
        .decode_mipmap(0)
        .map_err(text)?
        .into_rgba_image()
        .map_err(text)?;
    crate::encode_tex(image.width(), image.height(), image.as_raw(), &[])
}

/// A cube map or volume texture, neither of which fits a flat `.tex`.
fn is_cube(data: &[u8]) -> bool {
    let caps = data.get(112..116).map_or(0, |bytes| u32::from_le_bytes(bytes.try_into().unwrap()));
    data.starts_with(b"DDS ") && caps & 0x20_0200 != 0
}

fn move_blocks(data: &[u8]) -> Option<Vec<u8>> {
    let word = |at: usize| Some(u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?));
    if data.get(..4)? != b"DDS " {
        return None;
    }
    if is_cube(data) {
        return None;
    }
    let (height, width, mips) = (word(12)?, word(16)?, word(28)?.max(1));
    let (format, block) = match data.get(84..88)? {
        b"DXT1" => (Format::Bc1, 8),
        b"DXT5" => (Format::Bc3, 16),
        _ => return None,
    };
    let (w, h) = (u16::try_from(width).ok()?, u16::try_from(height).ok()?);
    // A `.tex` holds either one level or the full chain.
    if w == 0 || h == 0 || (mips != 1 && mips != width.max(height).ilog2() + 1) {
        return None;
    }
    let mut levels = Vec::new();
    let mut at = 128;
    for level in 0..mips {
        let blocks = |size: u32| ((size >> level).max(1) as usize).div_ceil(4);
        let size = blocks(width) * blocks(height) * block;
        levels.push(data.get(at..at + size)?);
        at += size;
    }
    let mut out = b"TEX\0".to_vec();
    out.extend(w.to_le_bytes());
    out.extend(h.to_le_bytes());
    out.extend([1, format.into(), 0, u8::from(mips > 1)]);
    levels.iter().rev().for_each(|level| out.extend(*level)); // a .tex starts with the smallest level
    Some(out)
}
