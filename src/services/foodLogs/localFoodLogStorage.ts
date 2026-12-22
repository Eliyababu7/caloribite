import AsyncStorage from "@react-native-async-storage/async-storage";
import { randomUUID } from "expo-crypto";
import { createCompatibleFoodLogStorage } from "./compatibleFoodLogStorage";
import { foodLogCoordination } from "./platformFoodLogCoordination";

export const foodLogStorage = createCompatibleFoodLogStorage(AsyncStorage, randomUUID, foodLogCoordination);
