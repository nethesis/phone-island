import React from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faVideoSlash } from '@fortawesome/free-solid-svg-icons'
import { useTranslation } from 'react-i18next'

interface VideoStreamingEmptyStateProps {
    className?: string
    title?: string
    message?: string
}

const VideoStreamingEmptyState: React.FC<VideoStreamingEmptyStateProps> = ({
    className = '',
    title,
    message
}) => {
    const { t } = useTranslation()

    return (
        <div className={`pi:flex pi:items-center pi:justify-center pi:bg-gray-100 pi:dark:bg-gray-800 pi:rounded-lg pi:border pi:border-gray-300 pi:dark:border-gray-700 ${className}`}>
            <div className="pi:flex pi:flex-col pi:items-center pi:justify-center pi:gap-4 pi:p-8">
                <FontAwesomeIcon
                    icon={faVideoSlash}
                    className="pi:text-3xl pi:text-gray-400 pi:dark:text-gray-600"
                />
                <div className="pi:text-center pi:[&>*+*]:mt-2 pi:[&>*+*]:mb-0">
                    <h3 className="pi:text-lg pi:font-semibold pi:text-gray-700 pi:dark:text-gray-300">
                        {title || t('VideoStreaming.Video not available')}
                    </h3>
                    <p className="pi:text-sm pi:text-gray-500 pi:dark:text-gray-400 pi:max-w-xs">
                        {message || t('VideoStreaming.The video feed is currently unavailable')}
                    </p>
                </div>
            </div>
        </div>
    )
}

export default VideoStreamingEmptyState
