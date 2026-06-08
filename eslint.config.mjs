// @ts-check
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import security from "eslint-plugin-security";

export default tseslint.config(
	eslint.configs.recommended,
	...tseslint.configs.recommended,
	security.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				project: "./tsconfig.json",
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			// Enforce consistent handling of promises
			"@typescript-eslint/no-floating-promises": "error",
			// Disallow explicit `any` — use `unknown` instead
			"@typescript-eslint/no-explicit-any": "error",
			// No unused vars (allow underscore-prefixed)
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
			// Prefer `const` over `let` where reassignment doesn't occur
			"prefer-const": "error",
			// Avoid Object.prototype built-ins called on `this`
			"no-prototype-builtins": "error",
			// Security: detect possible shell-like patterns on non-literal FS filenames
			"security/detect-non-literal-fs-filename": "warn",
			// Keep object shorthand consistent
			"object-shorthand": ["error", "always"],
			// No console.log — use console.error for intentional logging
			"no-console": ["warn", { allow: ["error", "warn"] }],
		},
	},
	{
		// Ignore generated / vendored files
		ignores: ["node_modules/**", "dist/**", "*.js", "*.mjs"],
	},
);
