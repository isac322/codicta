package main

import (
    "fixture.local/demo/tools"
    "fixture.local/worknested"
)

func throughInterface(s Speaker) {
    s.InterfaceTarget() // SITE interface
}

func throughCallback(callback func()) {
    callback()
}

func unicodeGeneric() {
    println("😀é"); tools.GenericTarget[int](1); tools.InferredTarget[int](2)
}

func throughLiteral(callback func()) {
    callback()
}

func throughBound(s Speaker) {
    invoke := s.InterfaceTarget
    invoke()
}

func installLiteral() {
    throughLiteral(func() {
        tools.GenericTarget[int](4)
    })
}

func main() {
    samePackageTarget() // SITE same-package
    tools.PackageTarget() // SITE package
    aliasDispatch()
    dotDispatch()
    w := Widget{}
    w.ValueTarget() // SITE value-method
    p := &Widget{}
    p.PointerTarget() // SITE pointer-method
    throughInterface(w)
    throughInterface(Other{})
    throughBound(w)
    throughBound(Other{})
    installLiteral()
    throughCallback(callbackTarget)
    throughCallback(callbackAlternate)
    callback := callbackTarget
    callback() // SITE callback
    tools.GenericTarget[int](1) // SITE generic
    tools.TaggedTarget[int](3)
    nested.WorkspaceTarget() // SITE workspace
}
