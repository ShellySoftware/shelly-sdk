import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { api, app, live, media } from "./ui.js";

export const useMedia = (kind, volume, path) => {
	const [file, setFile] = useState(null);

	useEffect(() => {
		if (!path) return;
		let isActive = true;
		let opened = null;
		media[kind](volume, path).then(found => {
			if (!isActive) return found.revoke();
			opened = found;
			setFile(found);
		});
		return () => {
			isActive = false;
			opened?.revoke();
			setFile(null);
		}
	}, [kind, volume, path]);

	return file;
}

export const useApi = path => {
	const [state, setState] = useState({ data: null, error: null, isLoading: !!path });
	const [round, setRound] = useState(0);
	const reload = useCallback(() => setRound(current => current + 1), []);

	useEffect(() => {
		if (!path) return setState({ data: null, error: null, isLoading: false });
		let isActive = true;
		setState(current => ({ ...current, isLoading: true }));
		api.get(path).then(
			data => isActive && setState({ data, error: null, isLoading: false }),
			error => isActive && setState({ data: null, error, isLoading: false })
		);
		return () => {
			isActive = false;
		}
	}, [path, round]);

	return { ...state, reload }
}

export const useLive = (channel, initial) => {
	const [data, setData] = useState(initial);

	useEffect(() => live.on(channel, setData), [channel]);

	return data;
}

const subscribeToApp = listener => {
	const stopTheme = app.on("theme", listener);
	const stopLanguage = app.on("language", listener);
	return () => {
		stopTheme();
		stopLanguage();
	}
}

export const useAppTheme = () => {
	const snapshot = useSyncExternalStore(subscribeToApp, () => `${app.theme}:${app.language}`);
	const [theme, language] = snapshot.split(":");
	return { theme, language }
}