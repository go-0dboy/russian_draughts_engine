package main

import (
	"checkers-solver/engine"
	"fmt"
)

func main() {
	for _, fen := range []string{"W:W22:B18,19,26,27", "W:WK22:B18,19,26,27"} {
		b, err := engine.ParseFEN(fen)
		if err != nil {
			panic(err)
		}
		fmt.Println(b.ToFEN())
		for _, m := range engine.GenerateMoves(b) {
			fmt.Println(m.Notation(), len(m.Captures))
		}
	}
}
