from site_pkg.mod import direct_target
from site_pkg.mod import callback_target, Widget, decorated_target
import site_pkg.mod as m
from site_pkg import reexport_target
from site_pkg.mod import *
from site_src_layout.targets import layout_target


def exercise():
    direct_target()  # SITE direct
    m.aliased_target()  # SITE alias
    reexport_target()  # SITE reexport
    glob_target()  # SITE glob
    w = Widget()
    w.method_target()  # SITE instance
    decorated_target()  # SITE decorated
    callback = callback_target
    callback()  # SITE callback
    layout_target()  # SITE src-layout


exercise()

def unicode_reexports():
    marker = "😀é"; reexport_target(); layout_target()
