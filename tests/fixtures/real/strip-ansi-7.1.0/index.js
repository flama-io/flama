import ansiRegex from 'ansi-regex';

export default function stripAnsi(string) {
	const _ansiRegex = ansiRegex();
	return String(string).replace(_ansiRegex, '');
}