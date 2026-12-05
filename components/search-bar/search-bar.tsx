'use client';

import React, { useState, useRef, useEffect } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '../ui/button';
import { ArrowRightIcon, Loader2Icon, SearchIcon } from 'lucide-react';
import { Label } from '../ui/label';
import { QobuzSearchResults } from '@/lib/qobuz-dl';
import AutocompleteCard from './autocomplete-card';
import CountryPicker from '../country-picker';


const SearchBar = ({
    onSearch,
    searching,
    setSearching,
    query
}: {
    onSearch: (query: string, searchFieldInput?: 'albums' | 'tracks') => void;
    searching: boolean;
    setSearching: React.Dispatch<React.SetStateAction<boolean>>;
    query: string;
}) => {
    const [searchInput, setSearchInput] = useState(query);
    const [results, setResults] = useState<QobuzSearchResults | null>(null);
    const [loading] = useState<boolean>(false);
    const [showCard, setShowCard] = useState(false);

    const inputRef = useRef<HTMLInputElement>(null);


    useEffect(() => {
        setSearchInput(query);
    }, [query]);

    useEffect(() => {
        if (inputRef.current) setSearchInput(inputRef.current.value);

        const handleKeydown = (event: KeyboardEvent) => {
            if (event.ctrlKey && event.key.toLowerCase() === 'k') {
                event.preventDefault();
                inputRef.current?.focus();
            }
        };
        window.addEventListener('keydown', handleKeydown);

        return () => {
            window.removeEventListener('keydown', handleKeydown);
        };
    }, []);

    useEffect(() => {
        setResults(null);
    }, [searchInput]);

    return (
        <div className='flex items-center gap-3 relative w-full max-w-[800px]'>
            <div
                onClick={() => inputRef.current?.focus()}
                className='bg-card/80 backdrop-blur-xl border border-border/50 relative w-full tracking-wide font-medium rounded-xl flex gap-2 items-center py-3 px-4 shadow-lg hover:shadow-xl transition-all duration-300 hover:border-primary/30'
            >

                <Label htmlFor='search' className='cursor-pointer'>
                    <SearchIcon className='!size-5 text-muted-foreground' />
                </Label>
                <Input
                    id='search'
                    className='focus-visible:outline-none focus-visible:ring-transparent select-none shadow-none outline-none border-none text-base placeholder:text-muted-foreground/60'
                    ref={inputRef}
                    placeholder='Search by name or paste a Qobuz link...'
                    value={searchInput}
                    autoComplete='off'
                    onFocus={(event: React.FocusEvent<HTMLInputElement>) => {
                        setShowCard(true);
                    }}
                    onBlur={() => setTimeout(() => setShowCard(false), 50)}
                    onKeyDown={(event: React.KeyboardEvent<HTMLInputElement>) => {
                        const target = event.currentTarget as HTMLInputElement;
                        if (event.key === 'Enter') {
                            setShowCard(false);
                            if (target.value.trim().length > 0 && !searching) {
                                setSearching(true);
                                onSearch(target.value.trim());
                            }
                        }
                    }}
                    onChange={(event) => {
                        setSearchInput(event.currentTarget.value);
                    }}
                />
                <div className='flex'>
                    <CountryPicker className='hidden sm:flex' />
                </div>
            </div>
            <Button
                size='icon'
                className='w-12 h-12 shrink-0 disabled:bg-muted bg-primary disabled:text-foreground text-primary-foreground hover:text-primary-foreground hover:bg-primary/90 shadow-lg hover:shadow-xl transition-all duration-300 hover:scale-105 rounded-xl'
                variant='ghost'
                onClick={() => {
                    if (searchInput.trim().length > 0 && !searching) {
                        setSearching(true);
                        onSearch(searchInput.trim());
                    }
                }}
                disabled={searching || !(searchInput.trim().length > 0)}
            >
                {searching ? <Loader2Icon className='animate-spin w-5 h-5' /> : <ArrowRightIcon className='w-5 h-5' />}
            </Button>
            <AutocompleteCard
                searchInput={searchInput}
                showCard={showCard}
                searching={searching}
                setSearching={setSearching}
                results={results}
                loading={loading}
                onSearch={onSearch}
            />
        </div>
    );
};

export default SearchBar;
