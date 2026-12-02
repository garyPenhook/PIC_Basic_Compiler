//! basil front end: lexer, parser, AST and semantic analysis (milestone M3).
//!
//! The back end (IR, optimiser, code generators, assembler driver) lives in the `backend` crate and is re-exported
//! here under its old module names, so `basil::codegen`, `basil::ir` and the rest keep working.

pub use backend::{asm, codegen, codegen16, codegen33, cycles, diag, driver, dwarf, expand, fxhash, ir, listing, opt, outline, peephole, toolchain, types};

pub mod ast;
pub mod cc;
pub mod cli;
pub mod embedded;
pub mod explain;
pub mod lexer;
pub mod lower;
pub mod parser;
pub mod pp;
pub mod project;
pub mod sema;
pub mod suggest;
