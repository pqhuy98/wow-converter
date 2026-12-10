package mdl

import (
	"testing"

	"github.com/pqhuy98/wow-converter/internal/formats/mdl/components"
	"github.com/pqhuy98/wow-converter/internal/formats/mdx"
	imath "github.com/pqhuy98/wow-converter/internal/math"
)

func TestExportBoundsEncloseVerticesAroundExtentMidpoint(t *testing.T) {
	m := New(NewMDLOptions{Name: "Off-center wall", FormatVersion: 800})
	m.Sequences = []components.Sequence{{Name: "Stand", Interval: [2]int{0, 1000}}}
	bone := components.NewBone("Wall")
	m.Bones = []*components.Bone{bone}
	for _, triangle := range [][3]imath.Vector3{
		{{-10000, 0, 0}, {0, 10000, 0}, {0, -10000, 0}},
		{{-11000, 0, 0}, {-10000, 1000, 0}, {-11000, 1000, 0}},
	} {
		geoset := &components.Geoset{Matrices: []components.Matrix{{Bones: []*components.Bone{bone}}}}
		var face components.Face
		for i, position := range triangle {
			vertex := &components.GeosetVertex{Position: position, Normal: imath.Vector3{0, 0, 1}, Matrix: &geoset.Matrices[0]}
			geoset.Vertices = append(geoset.Vertices, vertex)
			face.Vertices[i] = vertex
		}
		geoset.Faces = []components.Face{face}
		m.Geosets = append(m.Geosets, geoset)
	}
	m.Sync()
	data, err := m.ToMdx()
	if err != nil {
		t.Fatal(err)
	}
	parsed := mdx.NewModel()
	if err := parsed.LoadMdx(data); err != nil {
		t.Fatal(err)
	}

	checkSphere := func(name string, extent *mdx.Extent, geosets ...*mdx.Geoset) {
		t.Helper()
		center := imath.Vector3{}
		for axis := range center {
			center[axis] = float64((extent.Min[axis] + extent.Max[axis]) * 0.5)
		}
		var farthest float64
		for _, g := range geosets {
			for i := 0; i < len(g.Vertices); i += 3 {
				position := imath.Vector3{float64(g.Vertices[i]), float64(g.Vertices[i+1]), float64(g.Vertices[i+2])}
				farthest = max(farthest, imath.V3Distance(position, center))
			}
		}
		if radius := float64(extent.BoundsRadius); radius < farthest || radius > farthest+0.1 {
			t.Errorf("%s radius = %g, want just above %g measured from %v", name, radius, farthest, center)
		}
	}
	checkSphere("model", parsed.Extent, parsed.Geosets...)
	checkSphere("Stand sequence", parsed.Sequences[0].Extent, parsed.Geosets...)
	for _, g := range parsed.Geosets {
		checkSphere("geoset", g.Extent, g)
		checkSphere("geoset sequence", g.SequenceExtents[0], parsed.Geosets...)
	}
}
