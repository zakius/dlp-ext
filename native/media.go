package main

import (
	"encoding/json"
	"net/url"
	"os"
	"path"
	"strings"
)

// writeMediaPair writes a yt-dlp info JSON for a picture-only file and its separate sound, which
// players that stream with Media Source Extensions fetch as two files (see pictureAndSound in
// fallbacks.js). yt-dlp loads it with --load-info-json, downloads both and merges them with
// ffmpeg. The caller removes the file when the job ends.
func writeMediaPair(videoURL, audioURL, title string) (string, error) {
	id := mediaID(videoURL)
	if title == "" {
		title = id
	}
	info := map[string]any{
		"id":    id,
		"title": title,
		// No webpage_url: with one, yt-dlp answers a failed download by extracting that URL again,
		// which would save the picture alone and keep the next fallback step from running.
		"extractor":     "generic",
		"extractor_key": "Generic",
		"formats": []map[string]any{
			{"format_id": "video", "url": videoURL, "ext": mediaExt(videoURL), "acodec": "none"},
			{"format_id": "audio", "url": audioURL, "ext": mediaExt(audioURL), "vcodec": "none"},
		},
	}
	data, err := json.Marshal(info)
	if err != nil {
		return "", err
	}
	f, err := os.CreateTemp("", "ytdlp-media-*.json")
	if err != nil {
		return "", err
	}
	name := f.Name()
	if _, err = f.Write(data); err == nil {
		err = f.Close()
	} else {
		f.Close()
	}
	if err != nil {
		_ = os.Remove(name)
		return "", err
	}
	return name, nil
}

// mediaID is the file name without its extension, as yt-dlp's generic extractor names a bare file.
func mediaID(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "media"
	}
	name := path.Base(u.Path)
	name = strings.TrimSuffix(name, path.Ext(name))
	if name == "" || name == "." || name == "/" {
		return "media"
	}
	return name
}

func mediaExt(raw string) string {
	u, err := url.Parse(raw)
	if err == nil {
		if ext := strings.TrimPrefix(path.Ext(u.Path), "."); ext != "" && len(ext) <= 5 {
			return strings.ToLower(ext)
		}
	}
	return "mp4"
}
