package tools

func PackageTarget() { println("package-go") } // DEF package
func AliasedTarget() { println("alias-go") } // DEF alias
func DotTarget() { println("dot-go") } // DEF dot
func GenericTarget[T any](value T) { println("generic-go") } // DEF generic
