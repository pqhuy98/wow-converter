package character

import (
	"slices"
	"testing"

	"github.com/pqhuy98/wow-converter/internal/wow/formats/m2"
	"github.com/pqhuy98/wow-converter/internal/wowhead"
)

func TestCharacterCustomizationNoneClearsAbsentZeroSection(t *testing.T) {
	skin := &m2.Skin{SubMeshes: []m2.SkinSubMesh{
		{SubmeshID: 0}, {SubmeshID: 101}, {SubmeshID: 101}, {SubmeshID: 204},
	}}
	body := ExportCharacterParams{Customizations: map[string]int{"facialHair": 1107, "hair": 7412}, CustomizationOrder: []int{1107, 7412}}
	choices := map[int]parsedChoiceMeta{1107: {Geosets: []int{100}}, 7412: {Geosets: []int{204}}}
	mask := buildCharacterGeosetMask(skin, choices, body)
	for i, want := range []bool{true, false, false, true} {
		if mask[i].Checked != want {
			t.Fatalf("section %d checked=%v, want %v", mask[i].ID, mask[i].Checked, want)
		}
	}

	// An unavailable nonzero variant must not erase the default as if it were None.
	choices[1107] = parsedChoiceMeta{Geosets: []int{105}}
	mask = buildCharacterGeosetMask(skin, choices, body)
	if !mask[1].Checked || !mask[2].Checked || !mask[3].Checked {
		t.Fatalf("missing nonzero variant erased existing geometry: %+v", mask)
	}
}

func TestDefaultTabardEnablesBothBodySections(t *testing.T) {
	chest := EquipmentSlotData{SlotID: wowhead.SlotChest, Data: ItemMetadata{ZamGeosetGroup: []int{0, 0, 0, 0}}}
	tabard := EquipmentSlotData{SlotID: wowhead.SlotTabard, Data: ItemMetadata{ZamGeosetGroup: []int{0}}}
	equipment := []EquipmentSlotData{chest, tabard}
	ids, hidden := GetGeosetIdsFromEquipments(equipment)
	skin := &m2.Skin{SubMeshes: []m2.SkinSubMesh{
		{SubmeshID: 1201}, {SubmeshID: 1202}, {SubmeshID: 1301}, {SubmeshID: 2201}, {SubmeshID: 2202},
	}}
	mask := buildCharacterGeosetMask(skin, nil, ExportCharacterParams{GeosetIDs: ids, HideGeosetIDs: hidden})
	for i, want := range []bool{true, true, true, false, true} {
		if mask[i].Checked != want {
			t.Fatalf("section %d checked=%v, want %v", mask[i].ID, mask[i].Checked, want)
		}
	}
	collection, _ := GetGeosetIdsFromEquipments(equipment, []EquipmentSlotData{chest})
	if !slices.Contains(collection, 2201) || slices.Contains(collection, 2202) {
		t.Fatalf("chest collection sections = %v, want its original torso variant 2201", collection)
	}
	equipment[1].Data.ZamGeosetGroup = []int{-1}
	ids, hidden = GetGeosetIdsFromEquipments(equipment)
	mask = buildCharacterGeosetMask(skin, nil, ExportCharacterParams{GeosetIDs: ids, HideGeosetIDs: hidden})
	if mask[0].Checked || mask[1].Checked {
		t.Fatalf("a hidden tabard enabled a body section: %v", mask[:2])
	}
}
