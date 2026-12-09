mod other;
mod alpha;
mod globbed;
mod facade;
mod child;
use crate::alpha::beta::crate_use_target;
use globbed::*;

fn same_target() { println!("same-rust"); } // DEF same-module
fn closure_target() { println!("closure-rust"); } // DEF closure-inner
fn callback_target() { println!("callback-rust"); } // DEF callback
fn super_target() { println!("super-rust"); } // DEF super-use
fn macro_target() { println!("macro-rust"); } // DEF macro

macro_rules! invoke { () => { macro_target() }; }

struct Widget;
impl Widget {
    fn inherent_target(&self) { println!("inherent-rust"); } // DEF inherent
}
trait Speaker { fn static_target(&self); fn dyn_target(&self); }
impl Speaker for Widget {
    fn static_target(&self) { println!("static-rust"); } // DEF trait-static
    fn dyn_target(&self) { println!("dyn-rust"); } // DEF trait-dyn
}
fn with_dyn(x: &dyn Speaker) { x.dyn_target(); } // SITE trait-dyn

pub fn exercise() {
    same_target(); // SITE same-module
    other::mod_target(); // SITE other-mod
    crate_use_target(); // SITE crate-use
    child::exercise();
    facade::reexport_target(); // SITE pub-use
    glob_target(); // SITE glob
    fixture_dep::workspace_target(); // SITE workspace
    let w = Widget;
    w.inherent_target(); // SITE inherent
    w.static_target(); // SITE trait-static
    with_dyn(&w);
    let callback = callback_target;
    callback(); // SITE callback
    let closure = || closure_target(); // SITE closure-inner
    closure(); // SITE closure
    invoke!(); // SITE macro
}

pub fn exercise_cross_reexport() {
    fixture_dep::cross_target(); // SITE workspace-pub-use
}
