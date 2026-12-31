import { useEffect, useRef } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { apiFileToFileItem } from '@/features/explorer/fileTypes';
import logger from '@/lib/logger';
import { handleApiError } from '@/lib/errorHandler';
export const useFiles = (path = '/', page, pageSize, sortBy, sortOrder, scope) => {
    // While a folder loads, the last one stays on screen; not across tabs, where it would look like the wrong tab
    const shownFor = useRef(scope);
    const query = useQuery({
        queryKey: ['files', path, page, pageSize, sortBy, sortOrder],
        queryFn: async () => {
            logger.info("Fetching files", { path, page, pageSize, sortBy, sortOrder });
            try {
                const response = await api.fetchFiles(path, page, pageSize, sortBy, sortOrder);
                logger.info("Files fetched successfully", {
                    path,
                    count: response.files.length,
                    pagination: response.pagination
                });
                return {
                    files: response.files.map(apiFileToFileItem),
                    pagination: response.pagination,
                };
            }
            catch (error) {
                logger.error("Failed to fetch files", { path, error });
                handleApiError(error, 'network');
                throw error;
            }
        },
        placeholderData: shownFor.current === scope ? keepPreviousData : undefined,
        staleTime: 1000 * 60 * 5, // 5 minutes
        refetchOnWindowFocus: true,
    });
    const settled = query.isSuccess && !query.isPlaceholderData;
    useEffect(() => {
        if (settled)
            shownFor.current = scope;
    }, [settled, scope]);
    return {
        isPlaceholder: query.isPlaceholderData,
        files: query.data?.files || [],
        pagination: query.data?.pagination,
        isLoading: query.isLoading,
        isFetching: query.isFetching,
        isError: query.isError,
        error: query.error,
        refetch: query.refetch,
    };
};
