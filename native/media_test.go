package main

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
)

func TestMediaPairIsDownloadedInsteadOfTheURL(t *testing.T) {
	video := "https://cdn.invalid/o1/m366/AQNB.mp4?_nc_cat=100&oh=sig"
	pair, err := writeMediaPair(video, "https://cdn.invalid/o1/m412/AQPF.mp4?oh=sig", "")
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(pair)

	var info struct {
		ID, Title string
		Formats   []map[string]string
	}
	data, _ := os.ReadFile(pair)
	if err := json.Unmarshal(data, &info); err != nil {
		t.Fatal(err)
	}
	if info.ID != "AQNB" || info.Title != "AQNB" || len(info.Formats) != 2 ||
		info.Formats[0]["acodec"] != "none" || info.Formats[1]["vcodec"] != "none" || info.Formats[1]["ext"] != "mp4" {
		t.Fatalf("info JSON: %s", data)
	}

	args := buildYtdlpArgs(ytdlpJob{Preset: "best", DownloadDir: "/tmp/dl", MediaPair: pair, URL: video})
	if !slices.Equal(args[len(args)-2:], []string{"--load-info-json", pair}) || slices.Contains(args, video) {
		t.Fatalf("args: %q", args)
	}
}
