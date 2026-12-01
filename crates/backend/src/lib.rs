//! The back end shared by the BASIC compiler (basil) and the C compiler: the width-annotated IR, the
//! optimiser, the PIC18, PIC16 and dsPIC33 code generators, the assembler driver, listings and debug information.
//!
//! It knows nothing of any source language. Split out of basil unchanged (M0 of `C_Compiler/PLAN.md`); the one
//! edit to the code is that `abs_expand` and `minmax_expand` moved here from basil's `lower` as `expand`.

pub mod asm;
pub mod codegen;
pub mod codegen16;
pub mod codegen33;
pub mod cycles;
pub mod diag;
pub mod driver;
pub mod dwarf;
pub mod expand;
pub mod fxhash;
pub mod ir;
pub mod listing;
pub mod opt;
pub mod outline;
pub mod peephole;
pub mod toolchain;
pub mod types;
