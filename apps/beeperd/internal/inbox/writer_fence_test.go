package inbox

import (
	"context"
	"strings"
	"testing"

	"github.com/leonsilicon/leonsilicon.ai/apps/beeperd/internal/lockfile"
)

func TestWriterFenceSurvivesRestartAndRefusesEveryWrite(t *testing.T) {
	home := t.TempDir()
	paths := PathsFromEnv(func(name string) string {
		if name == "BEEPERD_HOME" {
			return home
		}
		return ""
	})
	if err := paths.EnsureDirectories(); err != nil {
		t.Fatal(err)
	}
	session := Session{
		Homeserver: "https://example.invalid", UserID: "@owner:example.invalid",
		DeviceID: "TEST", AccessToken: "fixture",
	}
	if err := session.Save(paths.Session); err != nil {
		t.Fatal(err)
	}
	lock, err := lockfile.TryAcquire(paths.Lock)
	if err != nil || lock == nil {
		t.Fatalf("owner lock: %v", err)
	}
	if _, err := paths.SetWriterFence(true); err == nil {
		t.Fatal("changed fence while a daemon owned the store")
	}
	lock.Release()
	first, err := paths.SetWriterFence(true)
	if err != nil || first == nil || first.DeviceID != session.DeviceID {
		t.Fatalf("engage fence: %#v %v", first, err)
	}
	second, err := paths.SetWriterFence(true)
	if err != nil || second == nil || *first != *second {
		t.Fatalf("repeated engagement changed the transfer record: %#v %v", second, err)
	}
	lock, err = lockfile.TryAcquire(paths.Lock)
	if err != nil || lock == nil {
		t.Fatalf("receive-only daemon lock: %v", err)
	}
	if _, err := paths.StoppedWriterFence(); err == nil {
		t.Fatal("accepted a final rollback checkpoint while the receiver could advance its cursor")
	}
	lock.Release()
	checkpoint, err := paths.StoppedWriterFence()
	if err != nil || checkpoint == nil || *checkpoint != *first {
		t.Fatalf("stopped rollback checkpoint: %#v %v", checkpoint, err)
	}
	ib := New(Options{Paths: paths})
	ctx := context.Background()
	assertFenced := func(err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "Matrix writer is fenced") {
			t.Fatalf("expected writer refusal, got %v", err)
		}
	}
	_, err = ib.SendMessage(ctx, nil, false)
	assertFenced(err)
	_, err = ib.SendMessage(ctx, nil, true)
	assertFenced(err)
	_, err = ib.SendFile(ctx, nil)
	assertFenced(err)
	_, err = ib.SendReaction(ctx, nil)
	assertFenced(err)
	assertFenced(ib.PublishLinearIssue(ctx, "!room:example.invalid", nil))
	assertFenced(ib.PublishProjectAppearance(ctx, "!room:example.invalid", nil))
	assertFenced(ib.PublishProjectVisibility(ctx, nil))
	if _, err := paths.SetWriterFence(false); err != nil {
		t.Fatal(err)
	}
	if err := paths.RequireWriter(); err != nil {
		t.Fatal(err)
	}
}
