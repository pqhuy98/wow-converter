package directm2

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/pqhuy98/wow-converter/internal/converter/texturesource"
	"github.com/pqhuy98/wow-converter/internal/formats/mdl"
	"github.com/pqhuy98/wow-converter/internal/formats/mdl/components"
	"github.com/pqhuy98/wow-converter/internal/wow/formats/m2"
)

func TestOpaqueM2LayersUseSeparateTexture(t *testing.T) {
	const path = "item/test/armor.png"
	texture := &components.Texture{Image: "wow/item/test/armor.blp", WrapWidth: true, WowData: components.TextureWowData{PngPath: path}}
	track := &components.Animation{KeyFrames: map[int]any{0: texture}}
	material := &components.Material{Layers: []components.Layer{
		{FilterMode: components.BlendNone, Texture: texture},
		{FilterMode: components.BlendNone, TextureIDAnim: track},
		{FilterMode: components.BlendTransparent, Texture: texture, TextureIDAnim: track},
	}}
	result := ConvertResult{MDL: &mdl.MDL{Materials: []*components.Material{material}, Textures: []*components.Texture{texture}}, TexturePaths: map[string]struct{}{path: {}}}
	source := texturesource.Source{Kind: texturesource.KindBLP, FileDataID: 42}
	UseOpaqueTextures(result.MDL, "wow", map[string]texturesource.Source{path: source}, func(rel string) { result.TexturePaths[rel] = struct{}{} })
	const opaquePath = "opaque/" + path
	t.Cleanup(func() { texturesource.Unregister(opaquePath) })
	opaque := material.Layers[0].Texture
	if opaque == texture || opaque.ID != 1 || !opaque.WrapWidth || opaque.Image != "wow/opaque/item/test/armor.blp" || opaque.WowData.PngPath != opaquePath {
		t.Fatalf("opaque layer texture = %+v", opaque)
	}
	if material.Layers[1].TextureIDAnim.KeyFrames[0] != opaque || material.Layers[2].TextureIDAnim.KeyFrames[0] != texture || material.Layers[2].Texture != texture {
		t.Fatal("animated or alpha-tested layer points at the wrong texture")
	}
	if variant, ok := texturesource.Get(opaquePath); !ok || !variant.Opaque || variant.FileDataID != source.FileDataID {
		t.Fatalf("opaque texture source = %+v", variant)
	}
	if _, ok := result.TexturePaths[opaquePath]; !ok {
		t.Fatal("opaque variant missing from the export")
	}
}

func TestResolveTexturesUsesTypedOverridesBeforePositionalVariants(t *testing.T) {
	loader := &m2.Loader{
		Textures: []m2.TextureEntry{
			{FileDataID: 100},
			{FileDataID: 200},
			{FileDataID: 300},
		},
		TextureTypes: []uint32{0, 3, 4},
	}
	root := t.TempDir()
	getRaw := func(_ context.Context, id int) ([]byte, error) { return []byte{byte(id)}, nil }
	getName := func(_ context.Context, id int) (string, error) {
		return filepath.ToSlash(filepath.Join("item", "texture", fmt.Sprintf("%d.blp", id))), nil
	}

	resolved, err := ResolveTextures(context.Background(), loader, []int{701, 702, 703}, map[int]int{3: 903, 4: 904}, nil, filepath.Join(root, "sources"), root, getRaw, getName)
	if err != nil {
		t.Fatal(err)
	}
	if loader.Textures[0].FileDataID != 100 {
		t.Fatalf("type 0 source texture unexpectedly changed to %d", loader.Textures[0].FileDataID)
	}
	if loader.Textures[1].FileDataID != 903 || loader.Textures[2].FileDataID != 904 {
		t.Fatalf("typed overrides were not applied by M2 type: %#v", loader.Textures)
	}
	for _, id := range []int{100, 903, 904} {
		if _, ok := resolved.ValidTextures[textureKey{fileDataID: uint32(id)}]; !ok {
			t.Fatalf("resolved texture manifest missing exact replacement FID %d: %#v", id, resolved.ValidTextures)
		}
	}
	for _, id := range []int{701, 702, 703} {
		if _, ok := resolved.ValidTextures[textureKey{fileDataID: uint32(id)}]; ok {
			t.Fatalf("positional variant FID %d overrode explicit component mapping", id)
		}
	}
}

func TestResolveTexturesPreservesCreatureVariationSlots(t *testing.T) {
	for _, test := range []struct {
		name       string
		variations []int
		overrides  map[int]int
		want       []uint32
	}{
		{"all four", []int{701, 702, 703, 704}, nil, []uint32{701, 702, 703, 704}},
		{"sparse fourth", []int{701, 0, 0, 704}, nil, []uint32{701, 0, 0, 704}},
		{"fourth absent", []int{701}, nil, []uint32{701, 0, 0, 0}},
		{"typed fourth override", []int{701, 702, 703, 704}, map[int]int{5: 905}, []uint32{701, 702, 703, 905}},
	} {
		t.Run(test.name, func(t *testing.T) {
			loader := &m2.Loader{Textures: make([]m2.TextureEntry, 4), TextureTypes: []uint32{11, 12, 13, 5}}
			root := t.TempDir()
			getRaw := func(_ context.Context, id int) ([]byte, error) { return []byte{byte(id)}, nil }
			getName := func(_ context.Context, id int) (string, error) {
				return fmt.Sprintf("creature/texture_%d.blp", id), nil
			}
			resolved, err := ResolveTextures(context.Background(), loader, test.variations, test.overrides, nil, root, root, getRaw, getName)
			if err != nil {
				t.Fatal(err)
			}
			for i, want := range test.want {
				if got := loader.Textures[i].FileDataID; got != want {
					t.Fatalf("type %d resolved %d, want %d", loader.TextureTypes[i], got, want)
				}
				if want > 0 {
					if _, ok := resolved.ValidTextures[textureKey{fileDataID: want}]; !ok {
						t.Fatalf("missing resolved FID %d", want)
					}
				}
			}
		})
	}
}
