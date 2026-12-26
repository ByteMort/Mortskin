//! The JavaScript interface. Every function leaves its result in `OUTPUT` and returns 0 (ok) or 1 (error).

use std::{
    cell::RefCell,
    collections::HashMap,
    io::{self, Read, Seek, SeekFrom},
};

use ltk_wad::Wad;

use crate::Result;

#[link(wasm_import_module = "env")]
extern "C" {
    /// Reads synchronously from file `source` and returns the number of bytes. There is no write counterpart.
    fn read_source(source: u32, offset: f64, target: *mut u8, length: u32) -> u32;
}

pub struct Source {
    id: u32,
    size: u64,
    position: u64,
}

impl Read for Source {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let left = self.size.saturating_sub(self.position);
        let length = left.min(buffer.len() as u64) as u32;
        if length == 0 {
            return Ok(0);
        }
        let read =
            unsafe { read_source(self.id, self.position as f64, buffer.as_mut_ptr(), length) };
        self.position += read as u64;
        Ok(read as usize)
    }
}

impl Seek for Source {
    fn seek(&mut self, target: SeekFrom) -> io::Result<u64> {
        let position = match target {
            SeekFrom::Start(offset) => Some(offset),
            SeekFrom::End(offset) => self.size.checked_add_signed(offset),
            SeekFrom::Current(offset) => self.position.checked_add_signed(offset),
        };
        self.position = position.ok_or(io::ErrorKind::InvalidInput)?;
        Ok(self.position)
    }
}

thread_local! {
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static SCHEMA: RefCell<crate::repair::Schema> = RefCell::default();
    static WADS: RefCell<HashMap<u32, Wad<Source>>> = RefCell::new(HashMap::new());
}

fn finish(result: Result<Vec<u8>>) -> u32 {
    let (code, bytes) = match result {
        Ok(bytes) => (0, bytes),
        Err(message) => (1, message.into_bytes()),
    };
    OUTPUT.with(|output| *output.borrow_mut() = bytes);
    code
}

fn bytes<'a>(pointer: *const u8, length: usize) -> &'a [u8] {
    if length == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(pointer, length) }
    }
}

#[no_mangle]
pub extern "C" fn alloc(length: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; length].into_boxed_slice()) as *mut u8
}

/// # Safety
/// `pointer` must be the result of `alloc(length)`.
#[no_mangle]
pub unsafe extern "C" fn dealloc(pointer: *mut u8, length: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(pointer, length)));
}

#[no_mangle]
pub extern "C" fn output_ptr() -> *const u8 {
    OUTPUT.with(|output| output.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn output_len() -> usize {
    OUTPUT.with(|output| output.borrow().len())
}

#[no_mangle]
pub extern "C" fn output_clear() {
    OUTPUT.with(|output| *output.borrow_mut() = Vec::new());
}

#[no_mangle]
pub extern "C" fn hash_path(pointer: *const u8, length: usize) -> u64 {
    crate::hash_path(&String::from_utf8_lossy(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn wad_open(id: u32, size: f64) -> u32 {
    let source = Source { id, size: size as u64, position: 0 };
    finish(Wad::mount(source).map_err(|e| e.to_string()).map(|wad| {
        let index = crate::wad_index(&wad);
        WADS.with(|wads| wads.borrow_mut().insert(id, wad));
        index
    }))
}

#[no_mangle]
pub extern "C" fn wad_close(id: u32) {
    WADS.with(|wads| wads.borrow_mut().remove(&id));
}

#[no_mangle]
pub extern "C" fn wad_read(id: u32, hash: u64) -> u32 {
    finish(WADS.with(|wads| {
        let mut wads = wads.borrow_mut();
        crate::wad_read(wads.get_mut(&id).ok_or("@wadClosed")?, hash)
    }))
}

#[no_mangle]
pub extern "C" fn wad_damaged(id: u32) -> u32 {
    finish(WADS.with(|wads| Ok(crate::wad_damaged(wads.borrow_mut().get_mut(&id).ok_or("@wadClosed")?))))
}

#[no_mangle]
pub extern "C" fn wad_build(pointer: *const u8, length: usize) -> u32 {
    finish(crate::wad_build(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn mesh(pointer: *const u8, length: usize) -> u32 {
    finish(crate::mesh(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn skeleton(pointer: *const u8, length: usize) -> u32 {
    finish(crate::skeleton(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn animation(pointer: *const u8, length: usize) -> u32 {
    finish(crate::animation(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn texture(pointer: *const u8, length: usize, max_size: u32) -> u32 {
    finish(crate::texture(bytes(pointer, length), max_size))
}

#[no_mangle]
pub extern "C" fn encode_tex(
    pointer: *const u8,
    length: usize,
    original: *const u8,
    original_length: usize,
    width: u32,
    height: u32,
) -> u32 {
    let original = bytes(original, original_length);
    finish(crate::encode_tex(width, height, bytes(pointer, length), original))
}

/// `classes`: a sequence of u32 class hashes.
#[no_mangle]
pub extern "C" fn bin(
    pointer: *const u8,
    length: usize,
    classes: *const u8,
    classes_length: usize,
) -> u32 {
    let classes: Vec<u32> = bytes(classes, classes_length)
        .chunks_exact(4)
        .map(|chunk| u32::from_le_bytes(chunk.try_into().unwrap()))
        .collect();
    finish(crate::bin(bytes(pointer, length), &classes))
}

#[no_mangle]
pub extern "C" fn modpkg_open(pointer: *const u8, length: usize) -> u32 {
    finish(crate::modpkg::open(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn modpkg_rebuild(
    pointer: *const u8,
    length: usize,
    changes: *const u8,
    changes_length: usize,
    body: *const u8,
    body_length: usize,
) -> u32 {
    let changes = String::from_utf8_lossy(bytes(changes, changes_length));
    finish(crate::modpkg::rebuild(bytes(pointer, length), &changes, bytes(body, body_length)))
}

#[no_mangle]
pub extern "C" fn schema_clear() {
    SCHEMA.with(|schema| *schema.borrow_mut() = Default::default());
}

#[no_mangle]
pub extern "C" fn schema_learn(pointer: *const u8, length: usize) -> u32 {
    let learned = SCHEMA.with(|schema| schema.borrow_mut().learn(bytes(pointer, length)));
    finish(learned.map(|_| Vec::new()))
}

#[no_mangle]
pub extern "C" fn bin_inspect(pointer: *const u8, length: usize) -> u32 {
    finish(SCHEMA.with(|schema| crate::repair::inspect(&schema.borrow(), bytes(pointer, length))))
}

#[no_mangle]
pub extern "C" fn bin_apply(
    pointer: *const u8,
    length: usize,
    game: *const u8,
    game_length: usize,
    edits: *const u8,
    edits_length: usize,
) -> u32 {
    let edits = String::from_utf8_lossy(bytes(edits, edits_length));
    let (data, game) = (bytes(pointer, length), bytes(game, game_length));
    finish(SCHEMA.with(|schema| crate::repair::apply(&schema.borrow(), data, game, &edits)))
}

#[no_mangle]
pub extern "C" fn texture_info(pointer: *const u8, length: usize) -> u32 {
    finish(crate::repair::texture_info(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn dds_to_tex(pointer: *const u8, length: usize) -> u32 {
    finish(crate::repair::dds_to_tex(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn effects_apply(pointer: *const u8, length: usize, edits: *const u8, edits_length: usize) -> u32 {
    let edits = String::from_utf8_lossy(bytes(edits, edits_length));
    finish(crate::effects::apply(bytes(pointer, length), &edits))
}

#[no_mangle]
pub extern "C" fn static_mesh(pointer: *const u8, length: usize) -> u32 {
    finish(crate::effects::static_mesh(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn sound_events(pointer: *const u8, length: usize) -> u32 {
    finish(crate::sounds::events(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn sound_media(pointer: *const u8, length: usize) -> u32 {
    finish(crate::sounds::media(bytes(pointer, length)))
}

#[no_mangle]
pub extern "C" fn sound_audio(pointer: *const u8, length: usize, id: u32) -> u32 {
    finish(crate::sounds::audio(bytes(pointer, length), id))
}

#[no_mangle]
pub extern "C" fn sound_wem(pointer: *const u8, length: usize, channels: u32, rate: u32) -> u32 {
    finish(crate::sounds::pcm_wem(bytes(pointer, length), channels as u16, rate))
}

#[no_mangle]
pub extern "C" fn sound_replace(
    pointer: *const u8,
    length: usize,
    wem: *const u8,
    wem_length: usize,
    id: u32,
    prefix: u32,
) -> u32 {
    finish(crate::sounds::replace(bytes(pointer, length), id, bytes(wem, wem_length), prefix != 0))
}

#[no_mangle]
pub extern "C" fn sound_use_pcm(pointer: *const u8, length: usize, sizes: *const u8, sizes_length: usize) -> u32 {
    let sizes = String::from_utf8_lossy(bytes(sizes, sizes_length));
    finish(crate::sounds::use_pcm(bytes(pointer, length), &sizes))
}

/// Never called, because signatures are not verified.
fn no_random(_: &mut [u8]) -> std::result::Result<(), getrandom::Error> {
    Err(getrandom::Error::UNSUPPORTED)
}
getrandom::register_custom_getrandom!(no_random);
