pub fn workspace_target() { println!("workspace-rust"); } // DEF workspace
mod cross;
pub use cross::cross_target;
