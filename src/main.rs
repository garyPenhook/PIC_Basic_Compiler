//! basil — BASIC compiler for PIC microcontrollers.
//!
//! `basil prog.bas` compiles to `prog.hex` (with `prog.S` and `prog.map` beside it) through
//! pic-as. `--check` stops after the front end, `-S` stops after writing the assembly.

use std::process::ExitCode;

fn main() -> ExitCode {
    basil::cli::run(None)
}
