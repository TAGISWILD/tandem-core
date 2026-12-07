//! Orchestrator library: the merge queue (Phase 7), the upstream sync
//! engine (Phase 8), genesis (Phase 3) and their git/sandbox plumbing.
//! `main.rs` wires them into the service.

pub mod genesis;
pub mod git;
pub mod parallax_maintenance;
pub mod queue;
pub mod sandbox;
pub mod upstream;
