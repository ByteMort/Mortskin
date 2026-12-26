//! Reading and recoloring visual effects.

use std::{collections::HashMap, io::Cursor};

use ltk_hash::{BinHash, Hash as _, WadHash};
use ltk_mesh::StaticMesh;
use ltk_meta::property::{values, PropertyValueEnum as Value};
use serde_json::{json, Value as Json};

use crate::{hash_path, packet, repair::write_verified, text, Blob, Result};

/// Color adjustment in the units of the texture editor: degrees and −100…100.
#[derive(Clone, Copy, Default)]
struct Levels {
    hue: f32,
    saturation: f32,
    brightness: f32,
}

impl Levels {
    /// The same math as `tint` in `paint.js`, so that colors and textures shift together.
    fn apply(&self, [mut r, mut g, mut b]: [f32; 3]) -> [f32; 3] {
        let (max, min) = (r.max(g).max(b), r.min(g).min(b));
        let range = max - min;
        if self.hue != 0.0 && range > 0.0 {
            let hue = if max == r {
                (g - b) / range
            } else if max == g {
                2.0 + (b - r) / range
            } else {
                4.0 + (r - g) / range
            };
            let hue = (hue + self.hue / 60.0).rem_euclid(6.0);
            let (up, down) = (min + range * hue.fract(), max - range * hue.fract());
            (r, g, b) = match hue as u32 {
                0 => (max, up, min),
                1 => (down, max, min),
                2 => (min, max, up),
                3 => (min, down, max),
                4 => (up, min, max),
                _ => (max, min, down),
            };
        }
        let gray = 0.299 * r + 0.587 * g + 0.114 * b;
        let gain = 1.0 + self.brightness / 100.0;
        [r, g, b].map(|part| ((gray + (part - gray) * (1.0 + self.saturation / 100.0)) * gain).max(0.0))
    }

    fn is_neutral(&self) -> bool {
        self.hue == 0.0 && self.saturation == 0.0 && self.brightness == 0.0
    }
}

struct Edit {
    levels: Levels,
    /// Hash of a texture path -> the path that replaces it.
    textures: HashMap<u64, String>,
    color_class: BinHash,
}

impl Edit {
    fn structure(&self, inner: &mut values::Struct, in_color: bool) -> Result<()> {
        let in_color = in_color || inner.class_hash == self.color_class;
        inner.properties.values_mut().try_for_each(|value| self.value(value, in_color))
    }

    /// `in_color`: the value belongs to a `ValueColor`, where every vector is a color.
    fn value(&self, value: &mut Value, in_color: bool) -> Result<()> {
        let rebuild = |old: &values::Container| -> Result<values::Container> {
            let mut items = old.items().to_vec();
            items.iter_mut().try_for_each(|item| self.value(item, in_color))?;
            values::Container::new(old.item_kind(), items).map_err(text)
        };
        match value {
            Value::Vector4(color) if in_color && !self.levels.is_neutral() => {
                let [r, g, b] = self.levels.apply([color.value.x, color.value.y, color.value.z]);
                (color.value.x, color.value.y, color.value.z) = (r, g, b);
            }
            Value::Color(color) if !self.levels.is_neutral() => {
                let old = color.value;
                let [r, g, b] = self.levels.apply([old.r, old.g, old.b].map(f32::from));
                (color.value.r, color.value.g, color.value.b) = (r as u8, g as u8, b as u8);
            }
            Value::String(path) => {
                if let Some(new) = self.textures.get(&hash_path(&path.value)) {
                    path.value = new.clone();
                }
            }
            Value::WadChunkLink(link) => {
                if let Some(new) = self.textures.get(&link.value.0) {
                    link.value = WadHash(hash_path(new));
                }
            }
            Value::Struct(inner) => self.structure(inner, in_color)?,
            Value::Embedded(inner) => self.structure(&mut inner.0, in_color)?,
            Value::Container(old) => *old = rebuild(old)?,
            Value::UnorderedContainer(old) => old.0 = rebuild(&old.0)?,
            Value::Optional(old) => {
                if let Some(mut item) = old.value().cloned() {
                    self.value(&mut item, in_color)?;
                    *old = values::Optional::new(old.item_kind(), Some(item)).map_err(text)?;
                }
            }
            Value::Map(old) => {
                let mut entries = old.entries().to_vec();
                entries.iter_mut().try_for_each(|(_, item)| self.value(item, in_color))?;
                *old = values::Map::new(old.key_kind(), old.value_kind(), entries).map_err(text)?;
            }
            _ => {}
        }
        Ok(())
    }
}

/// Changes effects of a `.bin` and leaves every other record alone.
///
/// `edits`: `{record hash: {hue, saturation, brightness, textures: {path hash: new path}}}`
pub fn apply(data: &[u8], edits: &str) -> Result<Vec<u8>> {
    let edits: HashMap<u32, Json> = serde_json::from_str(edits).map_err(text)?;
    let mut file = crate::repair::parse(data)?;
    for (path, wanted) in edits {
        let object = file.objects_mut().get_mut(&BinHash(path)).ok_or("@noModObject")?;
        let level = |name: &str| wanted[name].as_f64().unwrap_or(0.0) as f32;
        let mut textures = HashMap::new();
        for (hash, new) in wanted["textures"].as_object().into_iter().flatten() {
            textures.insert(u64::from_str_radix(hash, 16).map_err(text)?, new.as_str().ok_or("@badRequest")?.to_owned());
        }
        let edit = Edit {
            levels: Levels { hue: level("hue"), saturation: level("saturation"), brightness: level("brightness") },
            textures,
            color_class: BinHash::hash_str("ValueColor"),
        };
        object.properties.values_mut().try_for_each(|value| edit.value(value, false))?;
    }
    write_verified(&file)
}

/// Decodes a static mesh (`.scb` or `.sco`), as used by mesh particles, into separate triangles.
pub fn static_mesh(data: &[u8]) -> Result<Vec<u8>> {
    let mesh = if data.starts_with(b"[Obj") {
        StaticMesh::from_ascii(&mut Cursor::new(data))
    } else {
        StaticMesh::from_reader(&mut Cursor::new(data))
    }
    .map_err(text)?;
    let (mut positions, mut uvs) = (Vec::new(), Vec::new());
    for face in mesh.faces() {
        for (index, uv) in face.indices.iter().zip(face.uvs) {
            let vertex = mesh.vertices().get(*index as usize).ok_or("@badIndex")?;
            positions.extend(vertex.to_array());
            uvs.extend(uv.to_array());
        }
    }
    let mut blob = Blob::default();
    let header = json!({ "position": blob.f32(&positions), "uv": blob.f32(&uvs) });
    Ok(packet(header, &blob.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shift(hue: f32, saturation: f32, brightness: f32, color: [f32; 3]) -> [f32; 3] {
        Levels { hue, saturation, brightness }.apply(color)
    }

    #[test]
    fn levels_shift_colors() {
        assert_eq!(shift(120.0, 0.0, 0.0, [1.0, 0.0, 0.0]), [0.0, 1.0, 0.0]);
        assert_eq!(shift(-120.0, 0.0, 0.0, [1.0, 0.0, 0.0]), [0.0, 0.0, 1.0]);
        assert_eq!(shift(90.0, 0.0, 0.0, [0.5, 0.5, 0.5]), [0.5, 0.5, 0.5]);
        assert_eq!(shift(0.0, 0.0, -100.0, [0.3, 0.6, 0.9]), [0.0, 0.0, 0.0]);
        let gray = shift(0.0, -100.0, 0.0, [1.0, 0.0, 0.0]);
        assert!(gray.iter().all(|part| (part - 0.299).abs() < 1e-6));
        // Effect colors may be brighter than white and must stay so.
        assert_eq!(shift(120.0, 0.0, 0.0, [4.0, 0.0, 0.0]), [0.0, 4.0, 0.0]);
    }
}
