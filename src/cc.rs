//! `CFile`s compiled by `cbasil`, the C front end of the repository `C_Compiler`, instead of linked through XC8
//! (`--cc cbasil`; `C_Compiler/docs/adr/0011-basil-interop.md`).
//!
//! basil does not depend on that repository. It defines what such a compiler is given (`Compiler`), and the program built
//! there (its `basil-cc` crate) passes one to `cli::run`.

use backend::diag::SourceMap;
use backend::ir::Program;
use std::path::{Path, PathBuf};

/// A C compiler that works inside basil. It gets the lowered Basic program and returns it with the C routines added,
/// each `Extern` and `Export` turned into a direct call. It adds the C sources to `sources`, whose file numbers the
/// positions in the returned program use. The error is the rendered report.
pub type Compiler = fn(Program, Job, &mut SourceMap) -> Result<Program, String>;

/// What a `Compiler` is asked to build.
pub struct Job<'a> {
    /// The `CFile`s, in the order written.
    pub files: &'a [PathBuf],
    pub device: &'a devdesc::Device,
    /// `--dfp` and `--packs`: the C files read the headers of the same pack the program is assembled with.
    pub dfp: Option<&'a Path>,
    pub packs: &'a [PathBuf],
    /// The program's folder, searched for `#include`.
    pub include_dir: &'a Path,
}

/// What `--cc cbasil` says in a basil that has no `Compiler`.
pub const ABSENT: &str = "this basil has no C compiler of its own; the one in the C_Compiler repository does (cargo build --release there)";

/// What stops a program from using `cbasil`; the caller reports it.
pub fn unsupported(_p: &Program, dev: &devdesc::Device) -> Option<&'static str> {
    if !matches!(dev.device.family.as_str(), "pic18" | "dspic33") {
        return Some("cbasil compiles for the PIC18 and the dsPIC33 only so far");
    }
    None
}

/// Whether a basil that has a `Compiler` uses it when `--cc` does not say: only for the PIC18, where its programs came
/// out smaller than through XC8 (not on the dsPIC33; `C_Compiler/docs/adr/0011-basil-interop.md`).
pub fn default_for(dev: &devdesc::Device) -> bool {
    dev.device.family == "pic18"
}

/// Whether some `CFile` is machine code (an XC8 or XC-DSC object or library) that cbasil cannot read: such a program is built
/// by the vendor toolchain whole, as without `--cc cbasil` (ADR 0011).
pub fn has_object_file(p: &Program) -> bool {
    p.cfiles.iter().any(|f| !f.ends_with(".c"))
}
