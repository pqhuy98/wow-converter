package service

import (
	"slices"
	"testing"
)

func TestGeosetsForChoiceMatchesSelectedHairstyle(t *testing.T) {
	lookups := characterLookups{
		choiceToGeoset: map[int][]choiceElementRef{7964: {
			{ID: 2261, RelatedChoiceID: 844},
			{ID: 2278, RelatedChoiceID: 7986},
		}},
		geosetMap: map[int]int{2261: 3903, 2278: 3920},
	}
	choices := map[int]struct{}{844: {}, 7964: {}}
	if got := lookups.geosetsForChoice(7964, choices); !slices.Equal(got, []int{3903}) {
		t.Fatalf("woven vine geosets = %v, want [3903] for Loose Tail", got)
	}
}
