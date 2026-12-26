//! `ltk_modpkg` depends on `zstd`, which is written in C. The two functions it uses are provided here
//! with `ruzstd`, so that building for WASM needs no C compiler.
pub mod bulk {
    use std::io::{self, Read};

    pub fn compress(data: &[u8], _level: i32) -> io::Result<Vec<u8>> {
        let mut out = Vec::new();
        ruzstd::encoding::compress(data, &mut out, ruzstd::encoding::CompressionLevel::Fastest);
        Ok(out)
    }

    pub fn decompress(data: &[u8], capacity: usize) -> io::Result<Vec<u8>> {
        let decoder = ruzstd::decoding::StreamingDecoder::new(data)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))?;
        let mut out = Vec::new();
        // One extra byte is requested so that oversized data is not cut off silently.
        decoder.take(capacity as u64 + 1).read_to_end(&mut out)?;
        if out.len() > capacity {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "data is larger than expected"));
        }
        Ok(out)
    }
}
