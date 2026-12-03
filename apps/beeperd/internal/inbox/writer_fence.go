package inbox

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/leonsilicon/leonsilicon.ai/apps/beeperd/internal/host"
	"github.com/leonsilicon/leonsilicon.ai/apps/beeperd/internal/lockfile"
)

type WriterFence struct {
	ID       string `json:"id"`
	UserID   string `json:"userId"`
	DeviceID string `json:"deviceId"`
	FencedAt int64  `json:"fencedAt"`
}

func (p Paths) writerFencePath() string {
	return filepath.Join(p.State, "writer-fence.json")
}

func (p Paths) ReadWriterFence() (*WriterFence, error) {
	data, err := os.ReadFile(p.writerFencePath())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var fence WriterFence
	if err := json.Unmarshal(data, &fence); err != nil {
		return nil, err
	}
	if fence.ID == "" || fence.UserID == "" || fence.DeviceID == "" || fence.FencedAt <= 0 {
		return nil, errors.New("invalid Matrix writer fence")
	}
	return &fence, nil
}

func (p Paths) SetWriterFence(engaged bool) (*WriterFence, error) {
	lock, err := lockfile.TryAcquire(p.Lock)
	if err != nil {
		return nil, err
	}
	if lock == nil {
		return nil, errors.New("stop the daemon and quiesce its producers before changing the Matrix writer fence")
	}
	defer lock.Release()
	current, err := p.ReadWriterFence()
	if err != nil {
		return nil, err
	}
	if !engaged {
		if current == nil {
			return nil, nil
		}
		if err := os.Remove(p.writerFencePath()); err != nil {
			return nil, err
		}
		return nil, p.syncWriterFenceDirectory()
	}
	if current != nil {
		return current, p.syncWriterFenceDirectory()
	}
	session, err := LoadSession(p.Session)
	if err != nil {
		return nil, err
	}
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return nil, err
	}
	fence := &WriterFence{
		ID: hex.EncodeToString(id[:]), UserID: session.UserID,
		DeviceID: session.DeviceID, FencedAt: time.Now().UnixMilli(),
	}
	if err := host.WriteJSONAtomic(p.writerFencePath(), fence); err != nil {
		return nil, err
	}
	return fence, p.syncWriterFenceDirectory()
}

// StoppedWriterFence checks the exact home before taking a final rollback snapshot.
func (p Paths) StoppedWriterFence() (*WriterFence, error) {
	lock, err := lockfile.TryAcquire(p.Lock)
	if err != nil {
		return nil, err
	}
	if lock == nil {
		return nil, errors.New("stop the daemon and quiesce its relaunchers before taking the rollback baseline")
	}
	defer lock.Release()
	fence, err := p.ReadWriterFence()
	if err != nil {
		return nil, err
	}
	session, err := LoadSession(p.Session)
	if err != nil {
		return nil, err
	}
	if fence == nil || fence.UserID != session.UserID || fence.DeviceID != session.DeviceID {
		return nil, errors.New("the stopped home does not have a fence for its current Matrix device")
	}
	return fence, nil
}

func (p Paths) syncWriterFenceDirectory() error {
	directory, err := os.Open(filepath.Dir(p.writerFencePath()))
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

func (p Paths) RequireWriter() error {
	fence, err := p.ReadWriterFence()
	if err != nil || fence != nil {
		return toolError("refused", "Matrix writer is fenced")
	}
	return nil
}
