package main

import (
	"bufio"
	"reflect"
	"strings"
	"testing"
)

func TestParseArgs(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		want    []string
		wantErr bool
	}{
		{
			name:  "simple flags and quoted output",
			input: `--newline -o "%(title)s.%(ext)s"`,
			want:  []string{"--newline", "-o", "%(title)s.%(ext)s"},
		},
		{
			name:  "adjacent quoted flag value",
			input: `--format="bv*+ba/b" --cookies='my file.txt'`,
			want:  []string{"--format=bv*+ba/b", "--cookies=my file.txt"},
		},
		{
			name:  "empty quoted argument preserved",
			input: `--replace-in-metadata title "foo" ""`,
			want:  []string{"--replace-in-metadata", "title", "foo", ""},
		},
		{
			name:  "unicode title template",
			input: `-o "Żółć %(title)s.%(ext)s"`,
			want:  []string{"-o", "Żółć %(title)s.%(ext)s"},
		},
		{
			name:    "unterminated quote",
			input:   `-o "unterminated`,
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParseArgs(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got %v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %#v, want %#v", got, tc.want)
			}
		})
	}
}

func TestParseProgressLine(t *testing.T) {
	line := `YTDLP_PROG| 42.5%| 3.21MiB/s|00:12|"ARES DOSTA\u0141 CZAPKI \u017bEBY (100% | \u017b\u00f3\u0142\u0107)"`
	got, ok := ParseProgressLine(line)
	if !ok {
		t.Fatal("expected progress line to parse")
	}
	if got.Percent != 42.5 {
		t.Errorf("percent: got %v, want 42.5", got.Percent)
	}
	if got.Speed != "3.21MiB/s" {
		t.Errorf("speed: got %q", got.Speed)
	}
	if got.ETA != "00:12" {
		t.Errorf("eta: got %q", got.ETA)
	}
	wantTitle := "ARES DOSTAŁ CZAPKI ŻEBY (100% | Żółć)"
	if got.Title != wantTitle {
		t.Errorf("title: got %q, want %q", got.Title, wantTitle)
	}
}

func TestScanLinesCR(t *testing.T) {
	input := "line1\rline2\r\nline3\nline4"
	scanner := bufio.NewScanner(strings.NewReader(input))
	scanner.Split(scanLinesCR)
	var got []string
	for scanner.Scan() {
		got = append(got, scanner.Text())
	}
	want := []string{"line1", "line2", "line3", "line4"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v, want %#v", got, want)
	}
}

func TestBuildYtdlpArgs(t *testing.T) {
	tools := ToolsStatus{
		Ffmpeg:    ToolInfo{Found: true, Name: "ffmpeg", Path: "/usr/bin/ffmpeg"},
		JSRuntime: ToolInfo{Found: true, Name: "deno", Path: "/home/u/.deno/bin/deno"},
	}
	args := buildYtdlpArgs("1080p", "/tmp/dl", nil, tools, "", false, "https://youtu.be/abc")
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "--js-runtimes deno:/home/u/.deno/bin/deno") {
		t.Errorf("expected --js-runtimes deno, got: %s", joined)
	}
	if !strings.Contains(joined, "--no-playlist") {
		t.Errorf("expected --no-playlist by default, got: %s", joined)
	}
	if !strings.Contains(joined, "--trim-filenames 180") {
		t.Errorf("expected --trim-filenames 180, got: %s", joined)
	}
	if !strings.Contains(joined, "-P /tmp/dl") {
		t.Errorf("expected -P /tmp/dl, got: %s", joined)
	}
	if args[len(args)-2] != "--" || args[len(args)-1] != "https://youtu.be/abc" {
		t.Errorf("expected trailing -- <url>, got: %v", args[len(args)-2:])
	}

	// Respect user's explicit --js-runtimes and -o, and allow playlist=true
	args2 := buildYtdlpArgs("custom", "/tmp/dl", []string{"--js-runtimes", "quickjs", "-o", "%(id)s.%(ext)s"}, tools, "/tmp/c.txt", true, "https://youtu.be/abc?list=PL123")
	if strings.Contains(strings.Join(args2, " "), "deno:") {
		t.Errorf("should not override user --js-runtimes, got: %v", args2)
	}
	if strings.Contains(strings.Join(args2, " "), defaultOutputTemplate) {
		t.Errorf("should not override user -o template, got: %v", args2)
	}
	if !strings.Contains(strings.Join(args2, " "), "--cookies /tmp/c.txt") {
		t.Errorf("expected --cookies /tmp/c.txt, got: %v", args2)
	}
	if !strings.Contains(strings.Join(args2, " "), "--yes-playlist") {
		t.Errorf("expected --yes-playlist when playlist=true, got: %v", args2)
	}
}

func TestIsAccessError(t *testing.T) {
	if !IsAccessError("ERROR: [youtube] abc: Sign in to confirm your age.") {
		t.Error("expected age-gate to be detected as access error")
	}
	if !IsAccessError("ERROR: HTTP Error 403: Forbidden") {
		t.Error("expected 403 to be detected as access error")
	}
	if IsAccessError("ERROR: Unsupported URL: https://example.com") {
		t.Error("did not expect unsupported URL to be an access error")
	}
}

func TestParseAlreadyDownloaded(t *testing.T) {
	cases := []struct {
		line string
		want string
	}{
		{
			line: `[download] /home/user/Pobrane/Cool Video - @mkbhd - dQw4w9WgXcQ.mp4 has already been downloaded`,
			want: `/home/user/Pobrane/Cool Video - @mkbhd - dQw4w9WgXcQ.mp4`,
		},
		{
			line: `[download] /home/user/Pobrane/Cool Video - @mkbhd - dQw4w9WgXcQ.mp4 has already been downloaded and merged`,
			want: `/home/user/Pobrane/Cool Video - @mkbhd - dQw4w9WgXcQ.mp4`,
		},
	}
	for _, tc := range cases {
		p, ok := ParseAlreadyDownloaded(tc.line)
		if !ok {
			t.Fatalf("expected already-downloaded line to match: %s", tc.line)
		}
		if p != tc.want {
			t.Fatalf("got %q, want %q", p, tc.want)
		}
	}
}

func TestParseXDGDownloadDir(t *testing.T) {
	sample := `# Comment
XDG_DESKTOP_DIR="$HOME/Pulpit"
XDG_DOWNLOAD_DIR="$HOME/Pobrane"
`
	if got := parseXDGDownloadDir(sample, "/home/mama"); got != "/home/mama/Pobrane" {
		t.Fatalf("got %q, want /home/mama/Pobrane", got)
	}
}
