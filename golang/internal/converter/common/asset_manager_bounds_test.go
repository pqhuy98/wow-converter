package common

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/pqhuy98/wow-converter/internal/config"
	"github.com/pqhuy98/wow-converter/internal/formats/mdl"
	"github.com/pqhuy98/wow-converter/internal/formats/mdl/components"
	"github.com/pqhuy98/wow-converter/internal/formats/mdx"
	"github.com/pqhuy98/wow-converter/internal/math"
)

func TestExportModelsPreservesBoundsPaddingForOffCenterGeometry(t *testing.T) {
	cfg := config.DefaultConfig()
	manager := NewAssetManager(cfg, nil, nil)
	cases := []struct {
		name        string
		tightBounds bool
		minX        float32
	}{
		{name: "padded", minX: -7530},
		{name: "tight", tightBounds: true, minX: 2500},
	}
	for _, spec := range cases {
		model := mdl.New(mdl.NewMDLOptions{Name: spec.name, FormatVersion: 800})
		bone := components.NewBone("Wall")
		model.Bones = []*components.Bone{bone}
		group := &components.Geoset{Matrices: []components.Matrix{{Bones: []*components.Bone{bone}}}}
		var face components.Face
		for i, position := range []math.Vector3{{2500, 0, 0}, {2510, 0, 0}, {2500, 10, 0}} {
			vertex := &components.GeosetVertex{Position: position, Normal: math.Vector3{0, 0, 1}, Matrix: &group.Matrices[0]}
			group.Vertices = append(group.Vertices, vertex)
			face.Vertices[i] = vertex
		}
		group.Faces = []components.Face{face}
		model.Geosets = []*components.Geoset{group}
		model.Sync()
		if model.Model.BoundsRadius > cfg.InfiniteExtentBoundRadiusThreshold {
			t.Fatal("fixture's centered radius must fall below the padding threshold")
		}
		manager.Models()[spec.name] = &Model{RelativePath: spec.name, MDL: model, TightBounds: spec.tightBounds}
	}

	folder := t.TempDir()
	if err := manager.ExportModels(context.Background(), folder); err != nil {
		t.Fatal(err)
	}
	for _, spec := range cases {
		data, err := os.ReadFile(filepath.Join(folder, cfg.AssetPrefix, spec.name+".mdx"))
		if err != nil {
			t.Fatal(err)
		}
		parsed := mdx.NewModel()
		if err := parsed.LoadMdx(data); err != nil {
			t.Fatal(err)
		}
		if got := parsed.Extent.Min[0]; got != spec.minX {
			t.Errorf("%s minimum X = %g, want %g", spec.name, got, spec.minX)
		}
	}
}
