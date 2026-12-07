package character

import (
	"slices"
	"strings"

	"github.com/pqhuy98/wow-converter/internal/formats/mdl"
	"github.com/pqhuy98/wow-converter/internal/formats/mdl/components"
	imath "github.com/pqhuy98/wow-converter/internal/math"
)

// Paired cloth already has front and back faces. Averaging them by position
// cancels the normals, and disabling culling draws both at the same depth.
func preserveCloakNormals(model *mdl.MDL) []*components.Geoset {
	var cloaks []*components.Geoset
	materials := make(map[*components.Material]*components.Material)
	for _, geoset := range model.Geosets {
		if !strings.HasPrefix(geoset.Name, "Cloak") || !hasPairedCloakFaces(geoset.Faces) {
			continue
		}
		cloaks = append(cloaks, geoset)
		if original := geoset.Material; original != nil {
			if materials[original] == nil && (original.TwoSided || slices.ContainsFunc(original.Layers, func(layer components.Layer) bool { return layer.TwoSided })) {
				material := *original
				material.ID = len(model.Materials)
				material.TwoSided = false
				material.Layers = slices.Clone(original.Layers)
				for i := range material.Layers {
					material.Layers[i].TwoSided = false
				}
				model.Materials = append(model.Materials, &material)
				materials[original] = &material
			}
			if material := materials[original]; material != nil {
				geoset.Material = material
			}
		}
	}
	return cloaks
}

func hasPairedCloakFaces(faces []components.Face) bool {
	if len(faces) == 0 || len(faces)%2 != 0 {
		return false
	}
	type vertex struct {
		position imath.Vector3
		matrix   *components.Matrix
		weights  [4]components.SkinWeight
	}
	keys := make(map[[3]vertex]struct{}, len(faces))
	for _, face := range faces {
		first := 0
		for i, v := range face.Vertices {
			if slices.Compare(v.Position[:], face.Vertices[first].Position[:]) < 0 {
				first = i
			}
		}
		var key [3]vertex
		for i := range key {
			v := face.Vertices[(first+i)%3]
			if len(v.SkinWeights) > len(key[i].weights) {
				return false
			}
			key[i].position, key[i].matrix = v.Position, v.Matrix
			copy(key[i].weights[:], v.SkinWeights)
		}
		if key[0].position == key[1].position || key[0].position == key[2].position || key[1].position == key[2].position {
			return false
		}
		keys[key] = struct{}{}
	}
	if len(keys) != len(faces) {
		return false
	}
	for key := range keys {
		if _, paired := keys[[3]vertex{key[0], key[2], key[1]}]; !paired {
			return false
		}
	}
	return true
}
