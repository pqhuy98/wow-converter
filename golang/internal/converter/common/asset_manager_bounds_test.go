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

func TestExportModelsPreservesMeasuredBounds(t *testing.T) {
	for _, ext := range []string{".mdx", ".mdl"} {
		t.Run(ext, func(t *testing.T) {
			cfg := config.DefaultConfig()
			cfg.MDX = ext == ".mdx"
			manager := NewAssetManager(cfg, nil, nil)
			cases := []struct {
				name string
				size float64
			}{{"off-center", 2}, {"large", 1000}}
			for _, spec := range cases {
				model := mdl.New(mdl.NewMDLOptions{Name: spec.name, FormatVersion: 800})
				model.Sequences = []components.Sequence{{Name: "Stand", Interval: [2]int{0, 1000}}}
				bone := components.NewBone("Wall")
				model.Bones = []*components.Bone{bone}
				group := &components.Geoset{Matrices: []components.Matrix{{Bones: []*components.Bone{bone}}}}
				var face components.Face
				for i, position := range []math.Vector3{{2500, 0, 0}, {2500 + 8*spec.size, 0, 0}, {2500, 6 * spec.size, 0}} {
					vertex := &components.GeosetVertex{Position: position, Normal: math.Vector3{0, 0, 1}, Matrix: &group.Matrices[0]}
					group.Vertices = append(group.Vertices, vertex)
					face.Vertices[i] = vertex
				}
				group.Faces = []components.Face{face}
				model.Geosets = []*components.Geoset{group}
				model.Sync()
				manager.Models()[spec.name] = &Model{RelativePath: spec.name, MDL: model}
			}

			folder := t.TempDir()
			if err := manager.ExportModels(context.Background(), folder); err != nil {
				t.Fatal(err)
			}
			for _, spec := range cases {
				data, err := os.ReadFile(filepath.Join(folder, cfg.AssetPrefix, spec.name+ext))
				if err != nil {
					t.Fatal(err)
				}
				parsed := mdx.NewModel()
				if cfg.MDX {
					err = parsed.LoadMdx(data)
				} else {
					err = parsed.LoadMdl(string(data))
				}
				if err != nil {
					t.Fatal(err)
				}
				g := parsed.Geosets[0]
				for _, e := range []*mdx.Extent{parsed.Extent, parsed.Sequences[0].Extent, g.Extent, g.SequenceExtents[0]} {
					want := float32(5 * spec.size)
					if e.Min[0] != 2500 || e.Max[0] != float32(2500+8*spec.size) || e.BoundsRadius < want || e.BoundsRadius > want+0.1 {
						t.Errorf("%s extent = %+v, want measured box with radius %g", spec.name, e, want)
					}
				}
			}
		})
	}
}
