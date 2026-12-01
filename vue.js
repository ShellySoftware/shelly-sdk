import { onScopeDispose, ref, shallowRef, toValue, watch } from "vue";
import { api, app, live, media } from "./ui.js";

export const useMedia = (kind, volume, path) => {
	const file = shallowRef(null);
	let opened = null;

	const close = () => {
		opened?.revoke();
		opened = null;
		file.value = null;
	}

	watch(() => toValue(path), async (current, _, onCleanup) => {
		close();
		if (!current) return;
		let isActive = true;
		onCleanup(() => {
			isActive = false;
		});
		const found = await media[kind](volume, current);
		if (!isActive) return found.revoke();
		opened = found;
		file.value = found;
	}, { immediate: true });

	onScopeDispose(close);
	return file;
}

export const useApi = path => {
	const data = shallowRef(null);
	const error = shallowRef(null);
	const isLoading = ref(false);
	const round = ref(0);

	watch([() => toValue(path), round], async ([current], _, onCleanup) => {
		if (!current) {
			data.value = null;
			isLoading.value = false;
			return;
		}
		let isActive = true;
		onCleanup(() => {
			isActive = false;
		});
		isLoading.value = true;
		try {
			const answer = await api.get(current);
			if (!isActive) return;
			data.value = answer;
			error.value = null;
		} catch (caught) {
			if (!isActive) return;
			error.value = caught;
		} finally {
			if (isActive) isLoading.value = false;
		}
	}, { immediate: true });

	return { data, error, isLoading, reload: () => round.value++ }
}

export const useLive = (channel, initial) => {
	const data = shallowRef(initial);
	onScopeDispose(live.on(channel, value => {
		data.value = value;
	}));
	return data;
}

export const useAppTheme = () => {
	const theme = ref(app.theme);
	const language = ref(app.language);
	const stopTheme = app.on("theme", value => {
		theme.value = value;
	});
	const stopLanguage = app.on("language", value => {
		language.value = value;
	});
	onScopeDispose(() => {
		stopTheme();
		stopLanguage();
	});
	return { theme, language }
}