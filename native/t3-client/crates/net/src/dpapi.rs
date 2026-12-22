//! Windows DPAPI wrapping for stored credentials.
//!
//! The blob is bound to the current Windows user by the OS, so a copied file
//! is useless on another account or machine. On other platforms the functions
//! report `Unsupported` instead of silently storing plaintext.

use crate::error::{Error, Result};

/// Extra entropy mixed into the protection, so another app's DPAPI blob with
/// the same user cannot be swapped in.
const ENTROPY: &[u8] = b"t3-native-net/v1";
const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

#[cfg(windows)]
pub(crate) fn protect(plaintext: &[u8]) -> Result<Vec<u8>> {
    unsafe { call(true, plaintext) }
}

#[cfg(windows)]
pub(crate) fn unprotect(ciphertext: &[u8]) -> Result<Vec<u8>> {
    unsafe { call(false, ciphertext) }
}

#[cfg(not(windows))]
pub(crate) fn protect(_plaintext: &[u8]) -> Result<Vec<u8>> {
    Err(Error::Unsupported("DPAPI is only available on Windows"))
}

#[cfg(not(windows))]
pub(crate) fn unprotect(_ciphertext: &[u8]) -> Result<Vec<u8>> {
    Err(Error::Unsupported("DPAPI is only available on Windows"))
}

#[cfg(windows)]
unsafe fn call(protect: bool, input: &[u8]) -> Result<Vec<u8>> {
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    if input.len() > u32::MAX as usize {
        return Err(Error::Protocol("credential blob too large".into()));
    }
    // DPAPI does not modify its input, but the signature is not const.
    let mut input_copy = input.to_vec();
    let in_blob = DataBlob {
        cb_data: input_copy.len() as u32,
        pb_data: input_copy.as_mut_ptr(),
    };
    let mut entropy = ENTROPY.to_vec();
    let entropy_blob = DataBlob {
        cb_data: entropy.len() as u32,
        pb_data: entropy.as_mut_ptr(),
    };
    let mut out = DataBlob {
        cb_data: 0,
        pb_data: ptr::null_mut(),
    };
    let ok = if protect {
        unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                &entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        }
    } else {
        unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                &entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        }
    };
    input_copy.fill(0);
    entropy.fill(0);
    if ok == 0 {
        return Err(Error::Io(std::io::Error::last_os_error()));
    }
    let result = unsafe { std::slice::from_raw_parts(out.pb_data, out.cb_data as usize).to_vec() };
    unsafe {
        LocalFree(out.pb_data.cast());
    }
    Ok(result)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_hides_plaintext() {
        let secret = b"access-token-1234 \x00 with a nul";
        let sealed = protect(secret).expect("protect");
        assert_ne!(sealed, secret);
        assert!(!sealed.windows(8).any(|w| w == &secret[..8]));
        let opened = unprotect(&sealed).expect("unprotect");
        assert_eq!(opened, secret);
    }

    #[test]
    fn rejects_tampered_blobs() {
        let mut sealed = protect(b"hello").expect("protect");
        let last = sealed.len() - 1;
        sealed[last] ^= 0xff;
        assert!(unprotect(&sealed).is_err());
        assert!(unprotect(b"not a dpapi blob").is_err());
    }
}
