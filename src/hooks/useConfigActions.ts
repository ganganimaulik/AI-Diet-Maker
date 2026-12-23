'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */
import { newConfigurationId, swappedConfigurations, withoutConfiguration } from '@/lib/configurations';
import { Dispatch, SetStateAction } from 'react';
import { Config, Ingredient, Meal, withDisabledDays } from '@/lib/types';

function editIngredient(ingredient: Ingredient, field: keyof Ingredient, value: any): Ingredient {
  const item = { ...ingredient, [field]: value };
  if (field === 'quantity') {
    item.weight = '';
    if (value === undefined) delete item.quantity;
  }
  if (field === 'weight' || field === 'isAuto') delete item.quantity;
  if (field === 'isAuto' && value) item.weight = '';
  if (field === 'weight' || field === 'quantity' || (field === 'isAuto' && !value)) {
    item.isAuto = false;
    item.minGrams = '';
    item.maxGrams = '';
  }
  return item;
}

/**
 * All config-mutation handlers for the diet builder, extracted from page.tsx.
 * Pure state updates over setConfig; no fetches.
 */
export function useConfigActions(
  setConfig: Dispatch<SetStateAction<Config>>,
  setActiveTab: (tab: string) => void
) {
  const updateGlobal = (field: string, value: any) => {
    setConfig(prev => ({
      ...prev,
      global: { ...prev.global, [field]: value }
    }));
  };

  // Dynamic Meals manipulators
  const addNewMeal = () => {
    const newMeal: Meal = {
      id: `meal-${Date.now()}`,
      name: 'New Meal',
      mealsPerDay: 1,
      cookQuantityMode: 'daily' as const,
      ingredients: [
        { name: 'Ingredient 1', weight: '0', isAuto: false }
      ],
      prepMethod: ''
    };
    setConfig(prev => ({
      ...prev,
      meals: [...(prev.meals || []), newMeal]
    }));
    setActiveTab(newMeal.id);
  };

  const deleteMeal = (id: string) => {
    setConfig(prev => {
      const remainingMeals = (prev.meals || []).filter(m => m.id !== id);

      // Daily variables belonging to this meal go with it. Left behind they
      // would still show in the Configurations tab while the prompt compiler
      // silently dropped them (it only keeps ingredients owned by a live meal).
      const dailyVariables: Config['dailyVariables'] = {};
      for (const day in (prev.dailyVariables || {})) {
        dailyVariables[day] = (prev.dailyVariables[day] || []).filter(ing => (ing.mealId || 'meal-chicken') !== id);
      }

      return { ...prev, meals: remainingMeals, dailyVariables };
    });
    setActiveTab('global');
  };

  const updateMeal = (id: string, field: keyof Meal, value: any) => {
    setConfig(prev => {
      const updated = (prev.meals || []).map(m => {
        if (m.id === id) {
          return { ...m, [field]: value };
        }
        return m;
      });
      return { ...prev, meals: updated };
    });
  };

  // Switches a meal on or off for one configuration. Its master Active switch is a
  // separate setting and still decides whether it appears on any day at all.
  const setMealActiveOnDay = (id: string, day: string, active: boolean) => {
    setConfig(prev => ({
      ...prev,
      meals: (prev.meals || []).map(m => {
        if (m.id !== id) return m;
        const daysOff = (m.disabledDays || []).filter(d => d !== day);
        return withDisabledDays(m, active ? daysOff : [...daysOff, day]);
      })
    }));
  };

  const reorderMeals = (draggedId: string, targetId: string) => {
    setConfig(prev => {
      const meals = [...(prev.meals || [])];
      const draggedIndex = meals.findIndex(m => m.id === draggedId);
      const targetIndex = meals.findIndex(m => m.id === targetId);
      if (draggedIndex === -1 || targetIndex === -1 || draggedIndex === targetIndex) return prev;

      const [draggedMeal] = meals.splice(draggedIndex, 1);
      meals.splice(targetIndex, 0, draggedMeal);

      return {
        ...prev,
        meals
      };
    });
  };

  const addMealIngredient = (mealId: string) => {
    const defaultIng: Ingredient = { name: 'New Item', weight: '0', isAuto: false };
    setConfig(prev => {
      const updated = (prev.meals || []).map(m => {
        if (m.id === mealId) {
          return { ...m, ingredients: [...m.ingredients, defaultIng] };
        }
        return m;
      });
      return { ...prev, meals: updated };
    });
  };

  const updateMealIngredient = (
    mealId: string,
    idx: number,
    field: keyof Ingredient,
    value: any
  ) => {
    setConfig(prev => {
      const updated = (prev.meals || []).map(m => {
        if (m.id === mealId) {
          const updatedIngs = [...m.ingredients];
          updatedIngs[idx] = editIngredient(updatedIngs[idx], field, value);
          return { ...m, ingredients: updatedIngs };
        }
        return m;
      });
      return { ...prev, meals: updated };
    });
  };

  const removeMealIngredient = (mealId: string, idx: number) => {
    setConfig(prev => {
      const updated = (prev.meals || []).map(m => {
        if (m.id === mealId) {
          return {
            ...m,
            ingredients: m.ingredients.filter((_, i) => i !== idx)
          };
        }
        return m;
      });
      return { ...prev, meals: updated };
    });
  };

  // Ingredients Lists manipulators (for Daily variables)
  const addIngredient = (target: 'daily', dayKey: string) => {
    setConfig(prev => {
      const defaultMealId = prev.meals[0]?.id || '';
      const defaultIng: Ingredient = {
        name: 'New Item',
        weight: '0',
        isAuto: false,
        personalOnly: false,
        mealId: defaultMealId
      };
      return {
        ...prev,
        dailyVariables: {
          ...prev.dailyVariables,
          [dayKey]: [...(prev.dailyVariables[dayKey] || []), defaultIng]
        }
      };
    });
  };

  const updateIngredient = (
    target: 'daily',
    index: number,
    field: keyof Ingredient,
    value: any,
    dayKey: string
  ) => {
    setConfig(prev => {
      const updated = [...(prev.dailyVariables[dayKey] || [])];
      updated[index] = editIngredient(updated[index], field, value);
      return {
        ...prev,
        dailyVariables: { ...prev.dailyVariables, [dayKey]: updated }
      };
    });
  };

  const removeIngredient = (target: 'daily', index: number, dayKey: string) => {
    setConfig(prev => ({
      ...prev,
      dailyVariables: {
        ...prev.dailyVariables,
        [dayKey]: (prev.dailyVariables[dayKey] || []).filter((_, idx) => idx !== index)
      }
    }));
  };

  const addConfiguration = () => {
    const key = newConfigurationId();
    setConfig(prev => ({
      ...prev,
      dailyVariables: { ...prev.dailyVariables, [key]: [] }
    }));
    return key;
  };

  const renameConfiguration = (key: string, name: string) => {
    setConfig(prev => {
      const dayNames = { ...prev.dayNames };
      if (name) dayNames[key] = name;
      else delete dayNames[key];
      return { ...prev, dayNames };
    });
  };

  const swapDayVariables = (dayA: string, dayB: string) => {
    setConfig(prev => ({ ...prev, ...swappedConfigurations(prev, dayA, dayB) }));
  };

  return {
    updateGlobal,
    addNewMeal,
    deleteMeal,
    updateMeal,
    setMealActiveOnDay,
    reorderMeals,
    addMealIngredient,
    updateMealIngredient,
    removeMealIngredient,
    addIngredient,
    updateIngredient,
    removeIngredient,
    addConfiguration,
    deleteConfiguration: (key: string) => setConfig(prev => withoutConfiguration(prev, key)),
    renameConfiguration,
    swapDayVariables
  };
}

export type ConfigActions = ReturnType<typeof useConfigActions>;
