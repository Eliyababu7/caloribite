import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";

import type { AppTheme } from "../theme/theme";
import { useAppTheme } from "../theme/theme";
import type { FoodLog, MealType } from "../types/food";
import { FoodCard } from "./FoodCard";
import { formatCalories } from "../utils/formatNutrition";

import type { BackupSnapshot } from "../services/foodLogs/foodLogBackupCoordinator";

type MealSectionProps = {
  moveOptions?: {
    move: (id: string, revision: number, destination: MealType) => Promise<boolean>;
    revisions: ReadonlyMap<string, number>;
    pending: BackupSnapshot["pendingMealMoves"];
    conflicts: BackupSnapshot["conflicts"];
  };
  mealType: MealType;
  foods: FoodLog[];
  onDeleteFood: (id: string) => Promise<void>;
  mutationPending?: boolean;
};

export function MealSection({
  mealType,
  foods,
  onDeleteFood,
  moveOptions,
  mutationPending = false,
}: MealSectionProps) {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const totalCalories = foods.reduce((sum, food) => sum + food.calories, 0);

  const itemLabel = foods.length === 1 ? "item" : "items";

  return (
    <View style={styles.section}>
      <View style={styles.header}>
        <Text style={styles.title} accessibilityRole="header">
          {mealType}
        </Text>

        <Text
          style={styles.summary}
          accessibilityLabel={`${foods.length} ${itemLabel}, ${formatCalories(totalCalories)} kilocalories`}
        >
          {foods.length} {itemLabel} • {formatCalories(totalCalories)} kcal
        </Text>
      </View>

      {foods.length === 0 ? (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyText}>No food added to this meal.</Text>
        </View>
      ) : (
        foods.map((food) => {
          const revision = moveOptions?.revisions.get(food.id);
          const pending = moveOptions?.pending.find(item => item.entryId === food.id);
          const conflict = moveOptions?.conflicts.some(item => item.entryId === food.id) ||
            pending?.outcome === "conflict" || pending?.outcome === "missing";
          return (
            <FoodCard
              key={food.id}
              food={food}
              onDelete={() => onDeleteFood(food.id)}
              disabled={mutationPending}
              moveStatus={conflict ? "Sync conflict. Move unavailable." : pending ? "Move pending" : undefined}
              onMove={moveOptions && revision && !pending && !conflict
                ? destination => moveOptions.move(food.id, revision, destination) : undefined}
            />
          );
        })
      )}
    </View>
  );
}

function createStyles(theme: AppTheme) {
  const { colors } = theme;

  return StyleSheet.create({
    section: {
      marginBottom: 18,
    },

    header: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      alignItems: "center",
      gap: 12,
      marginBottom: 10,
    },

    title: {
      fontSize: 19,
      fontWeight: "800",
      color: colors.text,
    },

    summary: {
      flexShrink: 1,
      maxWidth: "100%",
      fontSize: 13,
      fontWeight: "700",
      color: colors.textSecondary,
      textAlign: "right",
    },

    emptyCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 18,
      borderWidth: 1,
      borderColor: colors.border,
    },

    emptyText: {
      fontSize: 14,
      color: colors.textSecondary,
    },
  });
}
