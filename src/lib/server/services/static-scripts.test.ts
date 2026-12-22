import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

function sourceFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		return entry.isDirectory() ? sourceFiles(path)
			: entry.name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(entry.name) ? [path] : [];
	});
}

function visit(node: ts.Node, callback: (node: ts.Node) => void) {
	callback(node);
	ts.forEachChild(node, (child) => visit(child, callback));
}

// Each exception is a loop over a reviewed list of literal installation scripts.
// The boolean argument only selects an additional fixed Node installation command.
const fixedLists = new Map([
	['lib/server/services/onboarding.ts:nginxCmds', 'getNginxInstallCommands()'],
	['lib/server/services/onboarding.ts:installCmds', 'getInstallCommands(isBambuA1)'],
	['lib/server/services/onboarding.ts:onvifCmds', 'getOnvifInstallCommands()'],
	['lib/server/orchestration/protect-hub/bridge-provision.ts:commands', 'getInstallCommands(false)']
]);

function isLiteral(node: ts.Node): boolean {
	return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

it('allows only literal scripts or reviewed fixed-list elements in runStaticScript throughout src', () => {
	const seen = new Set<string>();
	for (const path of sourceFiles('src')) {
		const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
		visit(source, (node) => {
			if (!ts.isCallExpression(node) || node.expression.getText(source).split('.').at(-1) !== 'runStaticScript') return;
			const argument = node.arguments[2];
			const location = `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
			expect(argument, location).toBeDefined();
			if (isLiteral(argument)) return;
			// This rejects interpolated templates, concatenation, function calls,
			// and unreviewed variables, including those hidden in parentheses.
			expect(ts.isIdentifier(argument) && argument.text === 'cmd', location).toBe(true);
			let loop: ts.Node | undefined = node.parent;
			while (loop && !ts.isForOfStatement(loop)) loop = loop.parent;
			expect(loop && ts.isForOfStatement(loop), location).toBeTruthy();
			if (!loop || !ts.isForOfStatement(loop)) return;
			expect(loop.initializer.getText(source), location).toBe('const cmd');
			const list = loop.expression.getText(source);
			const key = `${relative('src', path)}:${list}`;
			const origin = fixedLists.get(key);
			expect(origin, location).toBeDefined();
			const declarations: ts.VariableDeclaration[] = [];
			visit(source, (candidate) => {
				if (ts.isVariableDeclaration(candidate) && candidate.name.getText(source) === list) declarations.push(candidate);
			});
			expect(declarations, location).toHaveLength(1);
			expect(declarations[0].initializer?.getText(source), location).toBe(origin);
			seen.add(key);
		});
	}
	expect([...seen].sort()).toEqual([...fixedLists.keys()].sort());
});

it('keeps the reviewed command factories free of interpolation and concatenation', () => {
	const source = ts.createSourceFile('go2rtc.ts', readFileSync('src/lib/server/services/go2rtc.ts', 'utf8'), ts.ScriptTarget.Latest, true);
	const factories = new Set(['getInstallCommands', 'getNginxInstallCommands', 'getOnvifInstallCommands']);
	for (const statement of source.statements) {
		if (!ts.isFunctionDeclaration(statement) || !factories.has(statement.name?.text ?? '')) continue;
		visit(statement, (node) => {
			expect(ts.isTemplateExpression(node), node.getText(source)).toBe(false);
			expect(ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken, node.getText(source)).toBe(false);
			if (ts.isArrayLiteralExpression(node)) expect(node.elements.every(isLiteral)).toBe(true);
			if (ts.isCallExpression(node)) {
				expect(node.expression.getText(source)).toBe('base.push');
				expect(node.arguments.every(isLiteral)).toBe(true);
			}
		});
	}
});

it('exposes executeOnContainer only with an argv array', () => {
	const source = ts.createSourceFile('ssh.ts', readFileSync('src/lib/server/services/ssh.ts', 'utf8'), ts.ScriptTarget.Latest, true);
	const declaration = source.statements.find((node): node is ts.FunctionDeclaration =>
		ts.isFunctionDeclaration(node) && node.name?.text === 'executeOnContainer');
	expect(declaration?.parameters[2].type?.getText(source)).toBe('string[]');
});
