package main

func samePackageTarget() { println("same-go") } // DEF same-package
func callbackTarget() { println("callback-go") } // DEF callback

type Widget struct{}
func (w Widget) ValueTarget() { println("value-go") } // DEF value-method
func (w *Widget) PointerTarget() { println("pointer-go") } // DEF pointer-method

type Speaker interface { InterfaceTarget() }
func (w Widget) InterfaceTarget() { println("interface-go") } // DEF interface

type Other struct{}
func (w Other) InterfaceTarget() { println("other-go") }
func callbackAlternate() { println("alternate-go") }
