import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

/** Relatório de horas em PDF para o contador (todos os funcionários e um funcionário). */

async function loginAdmin(page: Page) {
  await page.goto("/login");
  await page.getByLabel("E-mail").fill("admin@e2e.com");
  await page.getByLabel("Senha").fill("senha-e2e-segura");
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page.getByRole("heading", { name: "Funcionários" })).toBeVisible();
}

test("gera o PDF do contador (todos e um funcionário)", async ({ page }) => {
  await loginAdmin(page);
  await page.getByRole("button", { name: "Novo funcionário" }).click();
  const form = page.getByRole("dialog", { name: "Novo funcionário" });
  await form.getByLabel("Nome").fill("Contador Teste");
  await form.getByLabel("Matrícula").fill("PDF1");
  await form.getByLabel("Data de admissão").fill("2020-01-01");
  await form.getByLabel("Entrada").fill("08:00");
  await form.getByLabel("Saída").fill("17:00");
  await form.getByLabel("Tempo de almoço (min)").fill("60");
  await form.getByRole("button", { name: "Cadastrar" }).click();
  await expect(page.getByRole("heading", { name: "Contador Teste" })).toBeVisible();

  // Todos os funcionários.
  await page.getByRole("link", { name: "Banco de horas" }).first().click();
  const allDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "PDF de todos (contador)" }).click();
  const all = await allDownload;
  expect(all.suggestedFilename()).toMatch(/^relatorio-horas-todos-\d{4}-\d{2}-\d{2}_a_\d{4}-\d{2}-\d{2}\.pdf$/);
  const allBytes = readFileSync((await all.path()) ?? "");
  expect(allBytes.subarray(0, 5).toString()).toBe("%PDF-");
  expect(allBytes.length).toBeGreaterThan(2000);

  // Um funcionário.
  await page.getByRole("link", { name: "Contador Teste" }).click();
  const oneDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Gerar PDF" }).click();
  const one = await oneDownload;
  expect(one.suggestedFilename()).toContain("relatorio-horas-Contador-Teste-");
  expect(readFileSync((await one.path()) ?? "").subarray(0, 5).toString()).toBe("%PDF-");
});
