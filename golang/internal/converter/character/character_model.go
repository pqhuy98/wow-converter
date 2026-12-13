package character

import (
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/pqhuy98/wow-converter/internal/ansi"
	"github.com/pqhuy98/wow-converter/internal/converter/texturesource"
	animmap "github.com/pqhuy98/wow-converter/internal/converter/wowmodel/animation"
	"github.com/pqhuy98/wow-converter/internal/formats/mdl"
	"github.com/pqhuy98/wow-converter/internal/formats/mdl/components"
	pngfmt "github.com/pqhuy98/wow-converter/internal/formats/png"
	m2export "github.com/pqhuy98/wow-converter/internal/wow/export/m2"
	"github.com/pqhuy98/wow-converter/internal/wow/formats/m2"
	"github.com/pqhuy98/wow-converter/internal/wowhead"
)

// ExportCharacterAsMdl exports a player character with equipment and customizations.
func ExportCharacterAsMdl(ctx *ExportContext, metaData CharacterData, expansion wowhead.Expansion, keepCinematic bool, attackTag animmap.AttackTag) (*mdl.MDL, error) {
	start := time.Now()
	prep, err := prepareCharacterExport(ctx, metaData, expansion)
	if err != nil {
		return nil, err
	}
	if !ctx.Config.IsBulkExport {
		log.Printf("Character export - race: %d gender: %d", prep.RPCParams.Race, prep.RPCParams.Gender)
	}

	rpcBody := prep.RPCParams
	rpcBody.GeosetIDs = append(rpcBody.GeosetIDs, ctx.bodyGeosetIDs...)
	rpcBody.ExcludeAnimationIDs = getExcludedAnimIDs(keepCinematic, attackTag)
	if ctx.SequenceSelection != nil {
		rpcBody.ExcludeAnimationIDs = nil
	}

	charModel, err := ExportCharacterDirectAsModel(ctx, rpcBody)
	if err != nil {
		return nil, err
	}
	charMdl := charModel.MDL

	if err := applyPrebakedTexture(ctx, charMdl, prep); err != nil {
		return nil, err
	}
	if err := applyEquipmentsBodyTextures(ctx, charMdl, prep, expansion); err != nil {
		return nil, err
	}
	if err := applyCloakTexture(ctx, charMdl, prep.EquipmentSlots); err != nil {
		return nil, err
	}
	if err := attachEquipmentsWithModel(ctx, charMdl, prep.EquipmentSlots, metaData); err != nil {
		return nil, err
	}
	if err := applyCustomizationCollections(ctx, charMdl, metaData, prep, expansion); err != nil {
		return nil, err
	}

	hasTrousers := false
	for _, g := range charMdl.Geosets {
		if strings.HasPrefix(g.Name, "Trousers") && g.Name != "Trousers1" {
			hasTrousers = true
			break
		}
	}
	if hasTrousers {
		filtered := charMdl.Geosets[:0]
		for _, g := range charMdl.Geosets {
			if !strings.HasPrefix(g.Name, "Tabard") {
				filtered = append(filtered, g)
			}
		}
		charMdl.Geosets = filtered
	}

	if err := ApplyReplaceableTextures(ctx, charMdl, prep.ReplaceableTextures); err != nil {
		return nil, err
	}
	log.Printf("Character export took %s", ansi.Yellowf("%.2fs", time.Since(start).Seconds()))
	return charMdl, nil
}

type characterPrep struct {
	RPCParams           ExportCharacterParams
	PrebakedTexture     *int
	EquipmentSlots      []EquipmentSlotData
	ReplaceableTextures map[string]int
	ChrModelID          int
	ChrModelFlags       int
}

func prepareCharacterExport(ctx *ExportContext, metadata CharacterData, expansion wowhead.Expansion) (characterPrep, error) {
	if metadata.Character == nil {
		return characterPrep{}, fmt.Errorf("prepareCharacterExport: URL has no character metadata")
	}
	character := metadata.Character
	race, gender, clazz := character.Race, character.Gender, character.Class

	equipmentSlots := make([]EquipmentSlotData, 0)
	slotIDs := []wowhead.EquipmentSlot{
		wowhead.SlotHead, wowhead.SlotShoulder, wowhead.SlotShirt, wowhead.SlotChest,
		wowhead.SlotWaist, wowhead.SlotLegs, wowhead.SlotFeet, wowhead.SlotWrist,
		wowhead.SlotHands, wowhead.SlotMainHand, wowhead.SlotOffHand, wowhead.SlotShield,
		wowhead.SlotRanged, wowhead.SlotCloak, wowhead.SlotTabard, wowhead.SlotRobe,
		wowhead.SlotHoldable, wowhead.SlotRangedRight,
	}
	for _, slotID := range slotIDs {
		itemID := 0
		if metadata.Equipment != nil {
			itemID = metadata.Equipment[strconv.Itoa(int(slotID))]
		}
		if itemID == 0 {
			continue
		}
		var shoulderSide *int
		if metadata.SeparateShoulders {
			if slotID == wowhead.SlotShoulder {
				side := 1
				shoulderSide = &side
			} else if slotID == wowhead.SlotRobe {
				// Dressing-room slot 14 maps to 20, but holds the left shoulder.
				slotID = wowhead.SlotShoulder
				side := 0
				shoulderSide = &side
			}
		}
		slot := int(slotID)
		zam := wowhead.ZamURL{Expansion: expansion, Type: wowhead.ZamTypeItem, DisplayID: itemID, SlotID: &slot}
		itemData, err := ProcessItemData(ctx.WowheadHTTP(), expansion, zam, race, gender, clazz)
		if err != nil {
			log.Printf("Failed to process item %d for slot %d: %v", itemID, slotID, err)
			continue
		}
		equipmentSlots = append(equipmentSlots, EquipmentSlotData{SlotID: slotID, Data: itemData, ShoulderSide: shoulderSide})
	}
	log.Printf("Equipments: %v", slotNames(equipmentSlots))

	geosetIDs, hideGeosetIDs := GetGeosetIdsFromEquipments(equipmentSlots)
	fileDataIDOverride, _ := checkCharacterFileDataIDOverride(ctx, metadata, expansion)

	customizations := map[string]int{}
	customizationOrder := []int{}
	if metadata.Creature != nil {
		for _, c := range metadata.Creature.CreatureCustomizations {
			customizations[strconv.Itoa(c.OptionID)] = c.ChoiceID
			customizationOrder = append(customizationOrder, c.ChoiceID)
		}
	}
	rpcParams := ExportCharacterParams{
		Race: race, Gender: gender,
		FileDataIDOverride: fileDataIDOverride,
		Customizations:     customizations,
		CustomizationOrder: customizationOrder,
		GeosetIDs:          geosetIDs,
		HideGeosetIDs:      hideGeosetIDs,
	}
	prebaked := selectPrebakedTextureID(metadata.TextureFiles)
	return characterPrep{
		RPCParams: rpcParams, PrebakedTexture: prebaked,
		EquipmentSlots: equipmentSlots, ReplaceableTextures: metadata.Textures,
		ChrModelID: character.ChrModel, ChrModelFlags: character.ChrModelFlags,
	}, nil
}

func selectPrebakedTextureID(textureFiles map[string][]wowhead.FileEntry) *int {
	if len(textureFiles) == 0 {
		return nil
	}
	keys := make([]string, 0, len(textureFiles))
	for k := range textureFiles {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if len(textureFiles[k]) > 0 {
			id := textureFiles[k][0].FileDataID
			return &id
		}
	}
	return nil
}

func slotNames(slots []EquipmentSlotData) []string {
	out := make([]string, len(slots))
	for i, s := range slots {
		out[i] = GetEquipmentSlotName(int(s.SlotID))
	}
	return out
}

func checkCharacterFileDataIDOverride(ctx *ExportContext, metadata CharacterData, expansion wowhead.Expansion) (*int, error) {
	if metadata.Character == nil || metadata.Character.ChrModel == 0 {
		return nil, nil
	}
	choices := map[string]struct{}{}
	if metadata.Creature != nil {
		for _, c := range metadata.Creature.CreatureCustomizations {
			choices[fmt.Sprintf("%d-%d", c.OptionID, c.ChoiceID)] = struct{}{}
		}
	}
	charCus, err := wowhead.FetchCharacterCustomization(ctx.WowheadHTTP(), expansion, metadata.Character.ChrModel)
	if err != nil {
		return nil, err
	}
	for _, option := range charCus.Options {
		for _, choice := range option.Choices {
			if _, ok := choices[fmt.Sprintf("%d-%d", option.ID, choice.ID)]; !ok {
				continue
			}
			for _, element := range choice.Elements {
				if element.CondModelFileDataId > 0 {
					id := element.CondModelFileDataId
					return &id, nil
				}
			}
		}
	}
	return nil, nil
}

func applyCustomizationCollections(ctx *ExportContext, charMdl *mdl.MDL, metadata CharacterData, prep characterPrep, expansion wowhead.Expansion) error {
	charCus, err := wowhead.FetchCharacterCustomization(ctx.WowheadHTTP(), expansion, prep.ChrModelID)
	if err != nil {
		return err
	}
	var customizations []wowhead.Customization
	if metadata.Creature != nil {
		customizations = metadata.Creature.CreatureCustomizations
	}
	type collectionEntry struct {
		model     *commonModel
		geosetIDs map[int]struct{}
	}
	collections := map[int]*collectionEntry{}
	var collectionOrder []int
	replaceableTextures := map[string]int{}

	for _, element := range selectedCustomizationElements(charCus, customizations) {
		if element.SkinnedModel != nil {
			sm := element.SkinnedModel
			entry := collections[sm.CollectionFileDataID]
			if entry == nil {
				entry = &collectionEntry{geosetIDs: map[int]struct{}{}}
				collections[sm.CollectionFileDataID] = entry
				collectionOrder = append(collectionOrder, sm.CollectionFileDataID)
			}
			geosetID := sm.GeosetType*100 + sm.GeosetID
			entry.geosetIDs[geosetID] = struct{}{}
		}
		if element.Material != nil {
			texFiles := charCus.TextureFiles[strconv.Itoa(element.Material.MaterialResourcesID)]
			for _, t := range texFiles {
				if (t.Race == prep.RPCParams.Race || t.Race == 0) &&
					(t.Gender == prep.RPCParams.Gender || t.Gender > 1) {
					for _, layer := range charCus.TextureLayers {
						if layer.ChrModelTextureTargetID == element.Material.TextureTarget {
							replaceableTextures[strconv.Itoa(layer.TextureType)] = t.FileDataID
						}
					}
				}
			}
		}
	}

	collectionSourceTextures := cloneReplaceableTextureMap(replaceableTextures)
	textureTypeToImage := reuseBakedCustomizationTextures(charMdl, replaceableTextures)

	for _, fileDataID := range collectionOrder {
		entry := collections[fileDataID]
		wantedIDs := make([]int, 0, len(entry.geosetIDs))
		for id := range entry.geosetIDs {
			wantedIDs = append(wantedIDs, id)
		}
		sort.Ints(wantedIDs)
		if entry.model == nil {
			model, err := ExportModelFileIDAsMdl(ctx, fileDataID, ExportModelOptions{
				TextureIDs:          textureIDsFromReplaceableTextures(collectionSourceTextures),
				ReplaceableTextures: collectionSourceTextures,
				GeosetMaskBuilder: func(skin *m2.Skin) []m2export.GeosetMaskEntry {
					selected := make(map[int]struct{})
					for _, geoset := range geosetsMatchingSubmeshIDs(collectionSelectionProxyModel(skin), wantedIDs) {
						selected[geoset.WowData.SubmeshID] = struct{}{}
					}
					return collectionGeosetMask(skin, selected, wantedIDs)
				},
			})
			if err != nil {
				return err
			}
			entry.model = model
		}
		itemMdl := entry.model.MDL
		itemMdl.Geosets = geosetsMatchingSubmeshIDs(itemMdl, wantedIDs)
		for i := range itemMdl.Textures {
			if img, ok := textureTypeToImage[itemMdl.Textures[i].WowData.Type]; ok {
				itemMdl.Textures[i].Image = img
			}
		}
		if err := ApplyReplaceableTextures(ctx, itemMdl, replaceableTextures); err != nil {
			return err
		}
		charMdl.Modify.AddMdlCollectionItemToModel(itemMdl)
	}
	return nil
}

// Material and mesh entries share the same variation condition.
func selectedCustomizationElements(meta wowhead.CharacterCustomization, customizations []wowhead.Customization) []wowhead.CustomizationElement {
	choices := map[int]bool{}
	selected := map[[2]int]bool{}
	for _, c := range customizations {
		choices[c.ChoiceID] = true
		selected[[2]int{c.OptionID, c.ChoiceID}] = true
	}
	var elements []wowhead.CustomizationElement
	for _, option := range meta.Options {
		for _, choice := range option.Choices {
			if !selected[[2]int{option.ID, choice.ID}] {
				continue
			}
			for _, element := range choice.Elements {
				if element.VariationChoiceID <= 0 || choices[element.VariationChoiceID] {
					elements = append(elements, element)
				}
			}
		}
	}
	return elements
}

// Collections share the base character's composited textures, including hair highlights.
func reuseBakedCustomizationTextures(charMdl *mdl.MDL, replaceableTextures map[string]int) map[int]string {
	images := map[int]string{}
	for _, t := range charMdl.Textures {
		if t == nil || t.WowData.Type < 0 {
			continue
		}
		key := strconv.Itoa(t.WowData.Type)
		if replaceableTextures[key] != 0 && t.Image != "" {
			images[t.WowData.Type] = t.Image
			delete(replaceableTextures, key)
		}
	}
	return images
}

func cloneReplaceableTextureMap(textures map[string]int) map[string]int {
	cloned := make(map[string]int, len(textures))
	for textureType, fileDataID := range textures {
		cloned[textureType] = fileDataID
	}
	return cloned
}

func attachEquipmentsWithModel(ctx *ExportContext, charMdl *mdl.MDL, equipmentSlots []EquipmentSlotData, metadata CharacterData) error {
	collectionTemplates := map[string]*commonModel{}
	attachmentList := map[wowhead.EquipmentSlot][]animmap.WoWAttachmentID{
		wowhead.SlotHead:        {animmap.WoWAttachmentHelm},
		wowhead.SlotShoulder:    {animmap.WoWAttachmentShoulderLeft, animmap.WoWAttachmentShoulderRight},
		wowhead.SlotWaist:       {animmap.WoWAttachmentBeltBuckle},
		wowhead.SlotCloak:       {animmap.WoWAttachmentBackpack},
		wowhead.SlotChest:       {},
		wowhead.SlotLegs:        {},
		wowhead.SlotFeet:        {},
		wowhead.SlotHands:       {},
		wowhead.SlotMainHand:    {animmap.WoWAttachmentHandRight},
		wowhead.SlotOffHand:     {animmap.WoWAttachmentHandLeft},
		wowhead.SlotShirt:       {},
		wowhead.SlotTabard:      {},
		wowhead.SlotWrist:       {},
		wowhead.SlotRobe:        {},
		wowhead.SlotShield:      {animmap.WoWAttachmentShield},
		wowhead.SlotRanged:      {animmap.WoWAttachmentHandLeft},
		wowhead.SlotHoldable:    {animmap.WoWAttachmentHandRight},
		wowhead.SlotRangedRight: {animmap.WoWAttachmentHandLeft},
	}

	backSheath := ctx.ForceSheathed
	if backSheath {
		for _, s := range equipmentSlots {
			if s.Data.InventoryType == InventoryShield || s.Data.InventoryType == InventoryRanged {
				backSheath = true
				break
			}
		}
	}

	for slotIndex := range equipmentSlots {
		slot := &equipmentSlots[slotIndex]
		slotID := slot.SlotID
		attachmentIDs, ok := attachmentList[slotID]
		if !ok {
			continue
		}
		if isWeaponEquipmentSlot(*slot) {
			inv := slot.Data.InventoryType
			if slotID == wowhead.SlotMainHand && ctx.WeaponInventoryTypes[0] == nil {
				ctx.WeaponInventoryTypes[0] = &inv
			}
			if slotID == wowhead.SlotOffHand && ctx.WeaponInventoryTypes[1] == nil {
				ctx.WeaponInventoryTypes[1] = &inv
			}
		}
		for i := range slot.Data.ModelFiles {
			attachmentID := animmap.WoWAttachmentID(-1)
			if len(attachmentIDs) > 0 {
				attachmentID = attachmentIDs[0]
			}
			if i < len(attachmentIDs) {
				attachmentID = attachmentIDs[i]
			}
			if slot.ShoulderSide != nil {
				if slot.Data.ModelFiles[i].ComponentID != *slot.ShoulderSide {
					continue
				}
				attachmentID = animmap.WoWAttachmentShoulderLeft
				if *slot.ShoulderSide == 1 {
					attachmentID = animmap.WoWAttachmentShoulderRight
				}
			}
			if slotID == wowhead.SlotOffHand && slot.Data.InventoryType == InventoryShield {
				attachmentID = animmap.WoWAttachmentShield
			}
			if slotID == wowhead.SlotMainHand && slot.Data.InventoryType == InventoryRanged {
				attachmentID = animmap.WoWAttachmentHandLeft
			}
			if ctx.ForceSheathed {
				log.Printf("attachmentId before sheathing %s", animmap.GetWoWAttachmentName(int(attachmentID)))
				log.Printf("slot.data.inventoryType %d", slot.Data.InventoryType)
				if slot.Data.InventoryType == InventoryRanged || slot.Data.InventoryType == InventoryShield ||
					attachmentID == animmap.WoWAttachmentShield {
					attachmentID = animmap.WoWAttachmentSheathShield
				}
				if attachmentID == animmap.WoWAttachmentHandRight {
					if backSheath {
						attachmentID = animmap.WoWAttachmentHipWeaponLeft
					} else {
						attachmentID = animmap.WoWAttachmentSheathMainHand
					}
				}
				if attachmentID == animmap.WoWAttachmentHandLeft {
					if backSheath {
						attachmentID = animmap.WoWAttachmentHipWeaponRight
					} else {
						attachmentID = animmap.WoWAttachmentSheathOffHand
					}
				}
				log.Printf("attachmentId after sheathing %s", animmap.GetWoWAttachmentName(int(attachmentID)))
			}
			if err := attachItemModel(ctx, charMdl, equipmentSlots, *slot, i, attachmentID, collectionTemplates, metadata); err != nil {
				return err
			}
		}
	}
	return nil
}

func logAttachResult(attachmentID animmap.WoWAttachmentID, itemMdl *mdl.MDL, ok bool, fileDataID int) {
	attachmentName := "collection"
	if attachmentID >= 0 {
		attachmentName = animmap.GetWoWAttachmentName(int(attachmentID))
	}
	itemName := filepath.Base(itemMdl.Model.Name)
	if ok {
		log.Printf("Attach %s -> %s (%d)", attachmentName, itemName, fileDataID)
	} else {
		log.Printf("%s", ansi.Redf("Failed to attach %s -> %s", attachmentName, itemName))
	}
}

func attachItemModel(ctx *ExportContext, charMdl *mdl.MDL, equipmentSlots []EquipmentSlotData, slotData EquipmentSlotData, idx int, attachmentID animmap.WoWAttachmentID, templates map[string]*commonModel, metadata CharacterData) error {
	itemData := slotData.Data
	if idx >= len(itemData.ModelFiles) {
		return nil
	}
	fileDataID := itemData.ModelFiles[idx].FileDataID
	modelTextureFiles := itemModelTextureFiles(itemData, idx)
	replaceable := itemReplaceableTextures(modelTextureFiles)
	templateKey := modelTextureTemplateKey(fileDataID, replaceableTextureTypeMap(replaceable))
	if colors := itemData.OriginalData.Item.ParticleColor; colors != nil {
		templateKey += fmt.Sprintf(":particle:%v", *colors)
	}

	if template, ok := templates[templateKey]; ok {
		enabled := FilterCollectionGeosets(equipmentSlots, slotData, template.MDL)
		forked := mdl.ForkCollectionModel(mdl.CollectionModel{RelativePath: template.RelativePath, MDL: template.MDL}, enabled)
		itemMdl := forked.MDL
		if err := ApplyReplaceableTextures(ctx, itemMdl, replaceable); err != nil {
			return err
		}
		charMdl.Modify.AddMdlCollectionItemToModel(itemMdl)
		logAttachResult(attachmentID, itemMdl, true, fileDataID)
		return nil
	}

	collectionMaskBuilder := equipmentCollectionGeosetMaskBuilder(ctx, equipmentSlots, fileDataID)
	opts := itemAttachmentModelOptions(modelTextureFiles, collectionMaskBuilder)
	opts.ParticleColor = itemData.OriginalData.Item.ParticleColor
	exported, err := ExportModelFileIDAsMdl(ctx, fileDataID, opts)
	if err != nil {
		return err
	}
	isCollection := mdl.CanAddMdlCollectionItemToModel(charMdl, exported.MDL)
	var itemMdl *mdl.MDL
	if isCollection {
		templates[templateKey] = exported
		enabled := FilterCollectionGeosets(equipmentSlots, slotData, exported.MDL)
		forked := mdl.ForkCollectionModel(mdl.CollectionModel{RelativePath: exported.RelativePath, MDL: exported.MDL}, enabled)
		itemMdl = forked.MDL
	} else {
		itemMdl = exported.MDL
	}
	if err := ApplyReplaceableTextures(ctx, itemMdl, replaceable); err != nil {
		return err
	}
	if isCollection {
		charMdl.Modify.AddMdlCollectionItemToModel(itemMdl)
		logAttachResult(attachmentID, itemMdl, true, fileDataID)
		return nil
	}
	if attachmentID < 0 {
		return nil
	}
	var attachment *components.WowAttachment
	for i := range charMdl.WowAttachments {
		if charMdl.WowAttachments[i].WowAttachmentID == int(attachmentID) {
			attachment = &charMdl.WowAttachments[i]
			break
		}
	}
	if attachment == nil {
		log.Printf("%s", ansi.Redf("Cannot find bone for wow attachment %d (%s)", attachmentID, animmap.GetWoWAttachmentName(int(attachmentID))))
		log.Printf("%s", ansi.Redf("No WoW attachments data found in this model %s", charMdl.Model.Name))
		logAttachResult(attachmentID, itemMdl, false, fileDataID)
		return nil
	}
	if attachmentID == animmap.WoWAttachmentHandLeft && (itemData.Flags&256) != 0 {
		itemMdl.Modify.FlipY()
	}
	for _, effect := range metadata.ItemEffects {
		if effect.Slot == int(slotData.SlotID) {
			log.Printf("Apply item visual %d", effect.Model)
			visual, err := ExportModelFileIDAsMdl(ctx, effect.Model, ExportModelOptions{})
			if err != nil {
				return err
			}
			for _, a := range itemMdl.WowAttachments {
				itemMdl.Modify.AddMdlItemToBone(cloneMDL(visual.MDL), a.Bone)
			}
		}
	}
	charMdl.Modify.AddMdlItemToBone(itemMdl, attachment.Bone)
	logAttachResult(attachmentID, itemMdl, true, fileDataID)
	return nil
}

func itemAttachmentModelOptions(modelTextureFiles []FileWithComponent, maskBuilder func(*m2.Skin) []m2export.GeosetMaskEntry) ExportModelOptions {
	return ExportModelOptions{
		TextureIDs:          itemModelTextureIDs(modelTextureFiles),
		ReplaceableTextures: itemReplaceableTextures(modelTextureFiles),
		GeosetMaskBuilder:   maskBuilder,
	}
}

func textureIDsFromReplaceableTextures(textures map[string]int) []int {
	seen := make(map[int]struct{}, len(textures))
	ids := make([]int, 0, len(textures))
	for _, id := range textures {
		if id <= 0 {
			continue
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	sort.Ints(ids)
	return ids
}

func modelTextureTemplateKey(fileDataID int, textures map[int]int) string {
	types := make([]int, 0, len(textures))
	for textureType, replacement := range textures {
		if replacement > 0 {
			types = append(types, textureType)
		}
	}
	sort.Ints(types)
	parts := []string{strconv.Itoa(fileDataID)}
	for _, textureType := range types {
		parts = append(parts, strconv.Itoa(textureType)+"="+strconv.Itoa(textures[textureType]))
	}
	return strings.Join(parts, ":")
}

func cloneMDL(src *mdl.MDL) *mdl.MDL {
	data, err := json.Marshal(src)
	if err != nil {
		return src
	}
	var out mdl.MDL
	if err := json.Unmarshal(data, &out); err != nil {
		return src
	}
	out.Modify = mdl.NewModify(&out)
	return &out
}

func applyCloakTexture(ctx *ExportContext, charMdl *mdl.MDL, slots []EquipmentSlotData) error {
	var cloakSlot *EquipmentSlotData
	for i := range slots {
		if slots[i].SlotID == wowhead.SlotCloak {
			cloakSlot = &slots[i]
			break
		}
	}
	if cloakSlot == nil || len(cloakSlot.Data.BodyTextureFiles) == 0 {
		return nil
	}
	texPath, err := ExportTexture(ctx, cloakSlot.Data.BodyTextureFiles[0].FileDataID)
	if err != nil {
		return err
	}
	ctx.AssetManager.AddPngTexture(texPath, false)
	tex := &components.Texture{
		ID: len(charMdl.Textures), Image: filepath.ToSlash(filepath.Join(ctx.Config.AssetPrefix, texPath)),
		WowData: components.TextureWowData{Type: 0, PngPath: texPath},
	}
	tex.Image = strings.Replace(tex.Image, ".png", ".blp", 1)
	charMdl.Textures = append(charMdl.Textures, tex)
	mat := &components.Material{
		ID: len(charMdl.Materials), ConstantColor: false, TwoSided: true,
		Layers: []components.Layer{{
			FilterMode: components.BlendTransparent, Texture: charMdl.Textures[len(charMdl.Textures)-1],
			TwoSided: true, Alpha: components.AnimatedOrStatic[float64]{Static: true, Value: 1},
		}},
	}
	charMdl.Materials = append(charMdl.Materials, mat)
	for i := range charMdl.Geosets {
		if strings.Contains(charMdl.Geosets[i].Name, "Cloak") {
			charMdl.Geosets[i].Material = charMdl.Materials[len(charMdl.Materials)-1]
		}
	}
	return nil
}

func applyPrebakedTexture(ctx *ExportContext, charMdl *mdl.MDL, prep characterPrep) error {
	if prep.PrebakedTexture == nil {
		return nil
	}
	texPath, err := ExportTexture(ctx, *prep.PrebakedTexture)
	if err != nil {
		return err
	}
	ctx.AssetManager.AddPngTexture(texPath, false)
	log.Printf("Character has prebaked texture %d %s", *prep.PrebakedTexture, texPath)
	newPath := filepath.ToSlash(filepath.Join(ctx.Config.AssetPrefix, texPath))
	newPath = strings.Replace(newPath, ".png", ".blp", 1)
	for i := range charMdl.Textures {
		if isPrebakedBaseTextureType(charMdl.Textures[i].WowData.Type) {
			charMdl.Textures[i].Image = newPath
			charMdl.Textures[i].WowData.PngPath = texPath
		}
	}
	for i := range charMdl.Geosets {
		for j := range charMdl.Geosets[i].Material.Layers {
			layer := &charMdl.Geosets[i].Material.Layers[j]
			if layer.Texture != nil && isPrebakedBaseTextureType(layer.Texture.WowData.Type) {
				layer.Texture.Image = newPath
				layer.Texture.WowData.PngPath = texPath
			}
		}
	}
	return nil
}

func isPrebakedBaseTextureType(textureType int) bool {
	return textureType == 1
}

func applyEquipmentsBodyTextures(ctx *ExportContext, charMdl *mdl.MDL, prep characterPrep, expansion wowhead.Expansion) error {
	if prep.PrebakedTexture != nil {
		return nil
	}
	nonCloak := 0
	for _, s := range prep.EquipmentSlots {
		if s.SlotID != wowhead.SlotCloak {
			nonCloak++
		}
	}
	if nonCloak == 0 {
		return nil
	}
	var baseTexture *components.Texture
	for i := range charMdl.Textures {
		if charMdl.Textures[i].WowData.Type == 1 {
			baseTexture = charMdl.Textures[i]
			break
		}
	}
	if baseTexture == nil {
		log.Printf("%s", ansi.Yellow("Character has no base texture with wowData.type === 1. Skipping body texture baking."))
		return nil
	}
	if baseTexture.Image == "" {
		return fmt.Errorf("cannot find the model's base texture (expansion %s may not match installed WoW build)", expansion)
	}
	log.Printf("Character has no prebaked texture. Using default texture: %s", baseTexture.WowData.PngPath)
	charCus, err := wowhead.FetchCharacterCustomization(ctx.WowheadHTTP(), expansion, prep.ChrModelID)
	if err != nil {
		return err
	}
	slotPriority := map[wowhead.EquipmentSlot]int{
		wowhead.SlotHead: 16, wowhead.SlotShoulder: 15, wowhead.SlotShirt: 1,
		wowhead.SlotChest: 7, wowhead.SlotWaist: 10, wowhead.SlotLegs: 5,
		wowhead.SlotFeet: 6, wowhead.SlotWrist: 6, wowhead.SlotHands: 8,
		wowhead.SlotMainHand: 17, wowhead.SlotOffHand: 18, wowhead.SlotTabard: 9,
	}
	type overlay struct {
		priority, componentID, fileDataID int
		section                           wowhead.TextureSectionEntry
	}
	var overlays []overlay
	for _, s := range prep.EquipmentSlots {
		if s.SlotID == wowhead.SlotCloak {
			continue
		}
		priority := slotPriority[s.SlotID]
		if s.SlotID == wowhead.SlotLegs && len(s.Data.ZamGeosetGroup) > 2 && s.Data.ZamGeosetGroup[2] > 0 {
			priority += 2
		}
		for _, f := range characterBodyTextureFiles(s.Data.BodyTextureFiles, prep.ChrModelFlags) {
			overlays = append(overlays, overlay{priority: priority, componentID: f.ComponentID, fileDataID: f.FileDataID})
		}
	}
	if len(overlays) == 0 {
		return nil
	}
	sort.SliceStable(overlays, func(i, j int) bool {
		if overlays[i].priority != overlays[j].priority {
			return overlays[i].priority < overlays[j].priority
		}
		return overlays[i].componentID < overlays[j].componentID
	})
	for i := range overlays {
		found := false
		for _, sec := range charCus.TextureSections {
			if sec.SectionType == overlays[i].componentID {
				overlays[i].section = sec
				found = true
				break
			}
		}
		if !found {
			log.Printf("%s", ansi.Redf("Texture section not found for file %d component %d", overlays[i].fileDataID, overlays[i].componentID))
		}
	}
	draws := make([]pngfmt.Draw, 0, len(overlays))
	for _, t := range overlays {
		if t.section.Width == 0 && t.section.Height == 0 {
			continue
		}
		rel, png, err := ExportTexturePNG(ctx, t.fileDataID)
		if err != nil {
			continue
		}
		draws = append(draws, pngfmt.Draw{
			PngData: png,
			PngPath: rel,
			X:       t.section.X, Y: t.section.Y,
			Width: t.section.Width, Height: t.section.Height,
		})
	}
	baseRel := TextureRelPath(ctx.Config.ExportAssetDir, baseTexture.WowData.PngPath)
	basePng, err := ResolveTexturePNGBytes(ctx, baseRel)
	if err != nil {
		return err
	}
	newPng, err := pngfmt.DrawPngsOnBasePng(basePng, draws)
	if err != nil {
		return err
	}
	hashInput := bodyTextureHashInput(baseRel, draws)
	sum := md5.Sum([]byte(hashInput))
	newName := fmt.Sprintf("%s-%s.png", ctx.OutputFile, hex.EncodeToString(sum[:]))
	texturesource.Register(newName, texturesource.Source{Kind: texturesource.KindPNG, PNG: newPng})
	newBlp := filepath.ToSlash(filepath.Join(ctx.Config.AssetPrefix, newName))
	newBlp = strings.Replace(newBlp, ".png", ".blp", 1)
	for i := range charMdl.Textures {
		if charMdl.Textures[i].WowData.Type == 1 {
			charMdl.Textures[i].Image = newBlp
			charMdl.Textures[i].WowData.PngPath = newName
		}
	}
	for i := range charMdl.Geosets {
		if charMdl.Geosets[i].Material == nil {
			continue
		}
		for j := range charMdl.Geosets[i].Material.Layers {
			layer := &charMdl.Geosets[i].Material.Layers[j]
			if layer.Texture != nil && layer.Texture.WowData.Type == 1 {
				layer.Texture.Image = newBlp
				layer.Texture.WowData.PngPath = newName
			}
		}
	}
	ctx.AssetManager.AddPngTexture(newName, true)
	return nil
}

// WoW preserves the natural feet on models with ChrModelFlags bit 0 set.
// This is a model contract, independent of the race and equipped item IDs.
func characterBodyTextureFiles(files []FileWithComponent, modelFlags int) []FileWithComponent {
	if modelFlags&1 == 0 {
		return files
	}
	filtered := make([]FileWithComponent, 0, len(files))
	for _, f := range files {
		if f.ComponentID != 7 {
			filtered = append(filtered, f)
		}
	}
	return filtered
}

func getExcludedAnimIDs(keepCinematic bool, attackTag animmap.AttackTag) []int {
	var excluded []int
	for animID := 0; animID < animmap.AnimNameCount(); animID++ {
		wc3 := animmap.GetWc3AnimInfo(animmap.GetWowAnimName(animID))
		if !keepCinematic && strings.Contains(wc3.WC3Name, "Cinematic") {
			excluded = append(excluded, animID)
			continue
		}
		if attackTag != "" && attackTag != animmap.AttackTagAuto && wc3.AttackTag != "" && wc3.AttackTag != string(attackTag) {
			excluded = append(excluded, animID)
		}
	}
	return excluded
}

// bodyTextureHashInput serializes texture inputs in a fixed order for stable asset names.
func bodyTextureHashInput(baseRel string, draws []pngfmt.Draw) string {
	var b strings.Builder
	b.WriteString(`{"basePng":`)
	b.WriteString(strconv.Quote(baseRel))
	b.WriteString(`,"textureDraws":[`)
	for i, draw := range draws {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`{"png":{"type":"Buffer","data":`)
		b.WriteString(jsonUint8Array(draw.PngData))
		b.WriteString(`},"pngPath":`)
		b.WriteString(strconv.Quote(draw.PngPath))
		fmt.Fprintf(&b, `,"x":%g,"y":%g,"width":%g,"height":%g}`, draw.X, draw.Y, draw.Width, draw.Height)
		b.WriteByte('}')
	}
	b.WriteString(`]}`)
	return b.String()
}

func jsonUint8Array(data []byte) string {
	var b strings.Builder
	b.WriteByte('[')
	for i, v := range data {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.Itoa(int(v)))
	}
	b.WriteByte(']')
	return b.String()
}
