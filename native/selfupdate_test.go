package main

import "testing"

func TestCompareSemver(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"2.0.0", "2.0.0", 0},
		{"v2.1.0", "2.0.9", 1},
		{"2.0.0", "2.0.1", -1},
		{"3.0.0-beta.1", "2.9.9", 1},
		{"1.9.0", "2.0.0", -1},
	}
	for _, tc := range cases {
		if got := compareSemver(tc.a, tc.b); got != tc.want {
			t.Errorf("compareSemver(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestGetRuntimeProvider(t *testing.T) {
	p, err := getRuntimeProvider("")
	if err != nil || p.Name() != "deno" {
		t.Fatalf("default provider: got (%v, %v)", p, err)
	}
	p2, err := getRuntimeProvider("quickjs")
	if err != nil || p2.Name() != "quickjs" {
		t.Fatalf("quickjs provider: got (%v, %v)", p2, err)
	}
	if _, err := getRuntimeProvider("bun"); err == nil {
		t.Fatal("expected bun to be rejected as managed runtime")
	}
}
