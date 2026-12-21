import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import type { AppTheme } from "../theme/theme";
import { useAppTheme } from "../theme/theme";
import { MEAL_TYPES } from "../utils/meal";
import type { FoodLog, MealType } from "../types/food";
import { formatCalories, formatMacroGrams } from "../utils/formatNutrition";

type FoodCardProps = {
  food: FoodLog;
  onDelete: () => Promise<void>;
  disabled?: boolean;
  onMove?: (meal: MealType) => Promise<boolean>;
  moveStatus?: string;
};

export function FoodCard({ food, onDelete, onMove, moveStatus, disabled = false }: FoodCardProps) {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Capture the displayed revision through the callback when the picker opens.
  const [choice, setChoice] = useState<typeof onMove>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = disabled || saving;
  const open = Boolean(onMove && choice);
  const select = async (meal: MealType) => {
    if (!choice || !onMove || busy) return;
    setSaving(true);
    try { setFailed(!await choice(meal)); }
    finally { setSaving(false); setChoice(undefined); }
  };

  return (
    <View style={styles.card}>
      <View style={styles.foodInfo}>
        <Text style={styles.foodName}>{food.foodName}</Text>

        <Text style={styles.foodMacros}>
          {food.mealType} • P {formatMacroGrams(food.protein)} g • C {formatMacroGrams(food.carbs)} g • F {formatMacroGrams(food.fat)} g
        </Text>
      </View>

      <View style={styles.foodRight}>
        <Text style={styles.foodCalories} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>{formatCalories(food.calories)} kcal</Text>

        {onMove && !open && (
          <Pressable accessibilityRole="button" accessibilityLabel={`Move ${food.foodName} to meal`}
            disabled={busy} accessibilityState={{ disabled: busy, expanded: false }}
            style={styles.actionButton} onPress={() => { setFailed(false); setChoice(() => onMove); }}>
            <Text style={styles.foodCalories}>Move to meal</Text>
          </Pressable>
        )}
        <Pressable
          onPress={onDelete}
          accessibilityRole="button"
          accessibilityLabel={`Delete ${food.foodName}`}
          accessibilityHint="Removes this food from your diary"
          accessibilityState={{ disabled: busy || open }}
          disabled={busy || open}
          style={styles.actionButton}
        >
          <Text style={[styles.deleteText, (busy || open) && styles.disabledText]}>
            Delete
          </Text>
        </Pressable>
      </View>
      {open && (
        <View style={styles.picker}>
          <Text style={styles.prompt}>Move {food.foodName} from {food.mealType} to</Text>
          {MEAL_TYPES.filter(meal => meal !== food.mealType).map(meal => (
            <Pressable key={meal} accessibilityRole="button" accessibilityLabel={`Move ${food.foodName} to ${meal}`}
              disabled={busy} style={[styles.actionButton, styles.option]} onPress={() => select(meal)}>
              <Text style={styles.foodCalories}>{meal}</Text>
            </Pressable>
          ))}
          <Pressable accessibilityRole="button" accessibilityLabel="Cancel move" disabled={saving}
            style={styles.actionButton} onPress={() => setChoice(undefined)}>
            <Text style={styles.foodMacros}>Cancel</Text>
          </Pressable>
        </View>
      )}
      {moveStatus && <Text accessibilityLiveRegion="polite" style={styles.prompt}>{moveStatus}</Text>}
      {failed && <Text accessibilityRole="alert" style={styles.prompt}>Could not move this food. Check the diary and try again.</Text>}
    </View>
  );
}

function createStyles(theme: AppTheme) {
  const { colors } = theme;

  return StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 18,
      borderWidth: 1,
      borderColor: colors.border,
      marginBottom: 12,
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      alignItems: "center",
      gap: 12,
    },

    foodInfo: {
      flex: 1,
      flexBasis: 140,
      minWidth: 0,
    },

    foodName: {
      fontSize: 17,
      fontWeight: "800",
      color: colors.text,
      marginBottom: 6,
    },

    foodMacros: {
      fontSize: 14,
      color: colors.textSecondary,
      lineHeight: 20,
    },

    foodRight: {
      flexShrink: 1,
      maxWidth: "100%",
      alignItems: "flex-end",
    },

    foodCalories: {
      fontSize: 16,
      fontWeight: "800",
      color: colors.accent,
      textAlign: "right",
    },

    picker: { width: "100%", flexDirection: "row", flexWrap: "wrap", gap: 8 },
    prompt: { width: "100%", color: colors.text, fontWeight: "600", fontSize: 15 },
    option: { borderRadius: 12, borderColor: colors.border, borderWidth: 1, paddingHorizontal: 14 },
    actionButton: {
      minWidth: 48,
      minHeight: 48,
      marginTop: 6,
      paddingHorizontal: 8,
      alignItems: "center",
      justifyContent: "center",
    },

    deleteText: {
      color: colors.danger,
      fontSize: 13,
      fontWeight: "700",
    },

    disabledText: {
      color: colors.disabledText,
    },
  });
}
