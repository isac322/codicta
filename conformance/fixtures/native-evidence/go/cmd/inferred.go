package main

import "fixture.local/demo/tools"

func exerciseInferredGeneric() {
    tools.InferredTarget(2) // SITE generic-inferred
}
