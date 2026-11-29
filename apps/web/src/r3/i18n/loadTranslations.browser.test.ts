import { getTranslationsSnapshot } from "gt-react";
import { expect, it } from "vite-plus/test";

import { initializeI18n } from "../../i18n/initializeI18n";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../i18n/locales";
import { m, setActiveLocale } from "../../i18n/messages";

const previousCopy = {
  en: ["Mention suggestions", "Restoring R3 Code", "Welcome to R3 Code"],
  de: ["Erwähnungsvorschläge", "R3 Code wird wiederhergestellt", "Willkommen bei R3 Code"],
  es: ["Sugerencias de menciones", "Restaurando R3 Code", "Te damos la bienvenida a R3 Code"],
  fr: ["Suggestions de mentions", "Restauration de R3 Code", "Bienvenue dans R3 Code"],
  ja: ["メンションの候補", "R3 Code を復元中", "R3 Code へようこそ"],
  ko: ["멘션 추천", "R3 Code 복원 중", "R3 Code에 오신 것을 환영합니다"],
  pl: ["Sugestie wzmianek", "Przywracanie R3 Code", "Witaj w R3 Code"],
  "pt-BR": ["Sugestões de menção", "Restaurando o R3 Code", "Boas-vindas ao R3 Code"],
  ru: ["Варианты упоминаний", "Восстановление R3 Code", "Добро пожаловать в R3 Code"],
  sv: ["Förslag på omnämnanden", "Återställer R3 Code", "Välkommen till R3 Code"],
  zh: ["提及建议", "正在恢复 R3 Code", "欢迎使用 R3 Code"],
};

it("resolves the previous R3 copy through GT in every supported locale", async () => {
  expect(Object.keys(previousCopy)).toEqual(SUPPORTED_LOCALES);
  initializeI18n(() => {});
  try {
    // Loading the catalogs one at a time outlasts the test timeout on a busy machine.
    const snapshots = await Promise.all(
      SUPPORTED_LOCALES.map((locale) => getTranslationsSnapshot(locale)),
    );
    for (const [index, [locale, expected]] of Object.entries(previousCopy).entries()) {
      if (locale !== DEFAULT_LOCALE) {
        expect(snapshots[index]?.[locale]?.["4bcfa3b976a421cf"]).toBeDefined();
      }
      setActiveLocale(locale);
      expect([
        m("Mention suggestions"),
        m("Restoring R3 Code"),
        m("Welcome to {app}", { app: "R3 Code" }),
      ]).toEqual(expected);
    }
  } finally {
    setActiveLocale(DEFAULT_LOCALE);
  }
});
