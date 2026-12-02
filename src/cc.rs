//! `CFile`s compiled by `cbasil`, the C front end of the sibling repository `C_Compiler`, instead of linked through XC8
//! (`--cc cbasil`, cargo feature `cbasil`; `C_Compiler/docs/adr/0011-basil-interop.md`).
//!
//! The Basic program is lowered first. `cbasil` then lowers the C files into the same `Program`: C routines get ids after
//! the Basic ones, each `Extern` routine's body becomes a direct call of the C function of that name, and each C declaration
//! of an `Export` routine becomes a direct call of it. No `basil_io`, no stub and no XC8 start-up code are left, so the
//! frame overlay, the call-graph stack proof and the inliner see one program.

use backend::ir::Program;
use std::path::PathBuf;

/// What stops a program from using `cbasil`; the caller reports it.
pub fn unsupported(_p: &Program, dev: &devdesc::Device) -> Option<&'static str> {
    if !matches!(dev.device.family.as_str(), "pic18" | "dspic33") {
        return Some("cbasil compiles for the PIC18 and the dsPIC33 only so far");
    }
    None
}

/// Whether some `CFile` is machine code (an XC8 or XC-DSC object or library) that cbasil cannot read: such a program is built
/// by the vendor toolchain whole, as without `--cc cbasil` (ADR 0011).
pub fn has_object_file(p: &Program) -> bool {
    p.cfiles.iter().any(|f| !f.ends_with(".c"))
}

#[cfg(feature = "cbasil")]
pub fn compile(p: Program, files: &[PathBuf], dev: &devdesc::Device, devices: &std::path::Path, include_dirs: Vec<PathBuf>) -> Result<Program, String> {
    use cbasil::lower::{Bind, Dir};
    let _ = devices;
    let mut p = p;
    for e in &p.exports {
        p.funcs[e.thunk].body = vec![backend::ir::S { st: backend::ir::St::Return, span: p.funcs[e.thunk].span }];
    }
    let mut binds = Vec::new();
    for &id in &p.ext_funcs {
        binds.push(Bind { name: p.funcs[id].name.clone(), host: id, dir: Dir::ToC });
    }
    for e in &p.exports {
        binds.push(Bind { name: e.name.clone(), host: e.func, dir: Dir::FromC });
    }
    let mut fo = cbasil::front::FrontOptions::default();
    // plain `char` is unsigned in XC8 and signed in XC-DSC (DS50003589 6.7.3.7, Table 9-1)
    fo.unsigned_char = dev.device.family == "pic18";
    fo.include_dirs = include_dirs;
    // the device pack's headers, after the program's own folder (`<xc.h>` includes the one for the part); a missing pack is
    // only an error when a C file includes one of them
    if let Ok(d) = backend::toolchain::resolve_dfp(None, &[], &dev.device.pack, &dev.device.pack_version) {
        for sub in ["pic/include", "pic/include/proc"] {
            let dir = d.dir.join(sub);
            if dir.is_dir() {
                fo.include_dirs.push(dir);
            }
        }
    }
    let mut out = cbasil::front::compile_hosted(files, p, &binds, dev, &fo);
    match out.program.take() {
        Some(program) => {
            if !out.report.is_empty() {
                eprint!("{}", out.report);
            }
            Ok(program)
        }
        None => Err(out.report),
    }
}

#[cfg(not(feature = "cbasil"))]
pub fn compile(_p: Program, _files: &[PathBuf], _dev: &devdesc::Device, _devices: &std::path::Path, _include_dirs: Vec<PathBuf>) -> Result<Program, String> {
    Err("this basil was built without the `cbasil` feature (cargo build --features cbasil)".into())
}
