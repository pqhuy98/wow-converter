package character

import (
	"testing"

	"github.com/pqhuy98/wow-converter/internal/formats/mdl"
	"github.com/pqhuy98/wow-converter/internal/formats/mdl/components"
	imath "github.com/pqhuy98/wow-converter/internal/math"
)

func TestPairedCloakPreservesAuthoredNormals(t *testing.T) {
	material := &components.Material{TwoSided: true, Layers: []components.Layer{{TwoSided: true}}}
	frontNormal, backNormal := imath.Vector3{0, -1, 0}, imath.Vector3{0, 1, 0}
	positions := [3]imath.Vector3{{0, 0, 0}, {1, 0, 0}, {0, 0, 1}}
	var front, back, oneSided components.Face
	for i, position := range positions {
		front.Vertices[i] = &components.GeosetVertex{Position: position, Normal: frontNormal}
		back.Vertices[2-i] = &components.GeosetVertex{Position: position, Normal: backNormal}
		oneSided.Vertices[i] = &components.GeosetVertex{Position: position, Normal: backNormal}
	}
	paired := &components.Geoset{Name: "Cloak2", Material: material, Faces: []components.Face{front, back}, Vertices: append(front.Vertices[:], back.Vertices[:]...)}
	single := &components.Geoset{Name: "Cloak1", Material: material, Faces: []components.Face{oneSided}, Vertices: oneSided.Vertices[:]}
	model := &mdl.MDL{Materials: []*components.Material{material}, Geosets: []*components.Geoset{paired, single}}
	mdl.NewModify(model).RecomputeNormals(preserveCloakNormals(model)...)
	if paired.Material.TwoSided || paired.Material.Layers[0].TwoSided || single.Material != material || !material.Layers[0].TwoSided {
		t.Fatal("only the fully paired cloak should enable back-face culling")
	}
	for i := range positions {
		if front.Vertices[i].Normal != frontNormal || back.Vertices[i].Normal != backNormal {
			t.Fatal("rebuilding normals must preserve both authored sides of the cloak")
		}
		if oneSided.Vertices[i].Normal != frontNormal {
			t.Fatal("unpaired cloth should still use the ordinary normal rebuild")
		}
	}
}
